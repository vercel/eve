import { describe, expect, it } from "vitest";
import { z } from "zod";

import { bindCoreAgentStepLifecycle, createBareCoreAgent } from "#embed/bare-core-agent.js";
import { conversationOf } from "#client/conversation.js";
import { ContextKey } from "#context/key.js";
import { AgentSessionRuntimeOverridesKey } from "#context/keys.js";
import { contextStorage } from "#context/container.js";
import { children as projectedChildren } from "#protocol/session-projection/public-view.js";
import { defineHarness } from "#shared/harness-definition.js";
import { buildSubagentRunInput } from "#subagents/tool.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import {
  createCoreActorRuntime,
  createFencedChildSessionsHost,
  type ChildUsageAttribution,
} from "#embed/core-actor.js";
import { readChildSessionsState } from "#hosts/fenced/child-sessions.js";
import { subagentsHarness } from "#embed/subagents-harness.js";
import {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  createResumableToolDriver,
  defineResumableTool,
} from "#hosts/fenced/durable-tools.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import { stackOf } from "#definitions/harness/stack.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { coreTestSession, ofType, scriptedSubagent } from "#testing/core-session.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { DEFAULT_ASK_QUESTION } from "#tools/core-default-tools.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always, once } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

describe("durable core subagents", () => {
  it("delegates to a named subagent in an isolated persisted session on the same storage", async () => {
    const researcher = createScriptedModel([
      { toolCall: { id: "lookup-1", input: { key: "alpha" }, name: "lookup" } },
      "Found alpha=42.",
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-1",
          input: { prompt: "Look up alpha" },
          name: "researcher",
        },
      },
      "Parent final: alpha is 42.",
    ]);

    const session = coreTestSession({
      agent: {
        instructions: "Coordinate subagents.",
        model: parent.model,
        name: "coordinator",
        subagents: {
          researcher: {
            description: "Looks up facts.",
            instructions: "Use lookup and summarize.",
            model: researcher.model,
            tools: {
              lookup: defineTool({
                description: "Look up a key.",
                execute: async ({ key }) => ({ key, value: 42 }),
                inputSchema: z.object({ key: z.string() }),
              }),
            },
          },
        },
      },
      sessionId: "parent-1",
    });

    const result = await session.send("What is alpha?");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toBe("Parent final: alpha is 42.");
    expect(researcher.callCount()).toBe(2);
    expect(parent.callCount()).toBe(2);
    expect(JSON.stringify(parent.calls[1]?.prompt)).toContain("Found alpha=42.");

    const childRecord = await session.runtime.getRecord("parent-1::sub::sub-1");
    expect(childRecord).toBeDefined();
    expect(childRecord?.sessionId).toBe("parent-1::sub::sub-1");
    expect(childRecord?.deliveredIds).toContain("subagent:turn_0:sub-1");
  });

  it("propagates subagent token usage into parent CallReceipt and limits.sessionUsage", async () => {
    const observedLimits: number[] = [];
    const worker = createScriptedModel([
      { text: "Worker analysis done.", usage: { inputTokens: 80, outputTokens: 20 } },
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-usage-1",
          input: { prompt: "Analyze" },
          name: "worker",
        },
        usage: { inputTokens: 30, outputTokens: 10 },
      },
      { text: "Should not run after budget exceeded", usage: { inputTokens: 10, outputTokens: 5 } },
    ]);

    const session = coreTestSession({
      agent: {
        limits: {
          sessionUsage: ({ total }) => {
            observedLimits.push(total.inputTokens);
            return total.inputTokens > 100;
          },
        },
        model: parent.model,
        name: "budgeted-parent",
        subagents: {
          worker: {
            description: "Heavy worker.",
            model: worker.model,
          },
        },
      },
      capabilities: { requestInput: false },
      sessionId: "budget-parent-1",
    });

    const result = await session.send("Run analysis");
    expect(result.status).toBe("idle");
    expect(result.exit?.kind).toBe("ended");
    expect(parent.callCount()).toBe(1);
    expect(observedLimits.at(-1)).toBe(110);

    const record = await session.runtime.getRecord("budget-parent-1");
    const total = storedProjection(record?.state).view.usage.total;
    expect(total.inputTokens).toBe(110);
    expect(total.outputTokens).toBe(30);
  });

  it("survives process restart mid-sleep without replaying completed subagent ctx.step", async () => {
    let clock = 2_000;
    let fetchRuns = 0;
    const storage = memory();

    const makeAgent = () => {
      const worker = createScriptedModel((opts) =>
        JSON.stringify(opts.prompt).includes("j-7-ticket")
          ? "Job j-7 ready."
          : { toolCall: { id: "poll-1", input: { job: "j-7" }, name: "poll_job" } },
      );
      const parent = createScriptedModel((opts) =>
        JSON.stringify(opts.prompt).includes("Job j-7 ready.")
          ? "All done: Job j-7 ready."
          : {
              toolCall: {
                id: "sub-sleep-1",
                input: { prompt: "Wait for j-7" },
                name: "worker",
              },
            },
      );
      return {
        agent: {
          model: parent.model,
          name: "parent-restart",
          subagents: {
            worker: {
              description: "Durable job poller.",
              model: worker.model,
              tools: {
                poll_job: defineResumableTool<
                  { readonly job: string },
                  { readonly ticket: { readonly id: string } }
                >({
                  description: "Fetch once, then sleep before completing.",
                  inputSchema: z.object({ job: z.string() }),
                  onSteer: "keep",
                  resume: ({ ticket }) => ({ done: { done: true, ticket } }),
                  start: ({ job }, ctx) => {
                    fetchRuns += 1;
                    return {
                      state: { ticket: { id: `${job}-ticket-${fetchRuns}` } },
                      wait: { wakeAt: ctx.now() + 10_000 },
                    };
                  },
                }),
              },
            },
          },
        },
        parent,
        worker,
      };
    };

    const first = coreTestSession({
      agent: makeAgent().agent,
      now: () => clock,
      sessionId: "restart-parent-1",
      storage,
    });

    const parked = await first.send("Start job j-7");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(12_000);
    expect(fetchRuns).toBe(1);
    expect(await first.scanDueAlarms(11_999)).toEqual([]);

    clock = 12_000;
    const restarted = coreTestSession({
      agent: makeAgent().agent,
      now: () => clock,
      sessionId: "restart-parent-1",
      storage,
    });
    expect(await restarted.scanDueAlarms(12_000)).toEqual(["restart-parent-1"]);

    const finished = await restarted.wake();
    expect(finished?.status).toBe("idle");
    expect(finished?.settledTurn?.output).toBe("All done: Job j-7 ready.");
    expect(fetchRuns).toBe(1);
    expect(await restarted.scanDueAlarms(12_000)).toEqual([]);
  });

  it("propagates parent cancel to both a parked sleeping child and an in-flight child", async () => {
    let clock = 1_000;
    const storage = memory();
    const sleeper = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-cancel-1",
              input: { prompt: "Sleep" },
              name: "sleeper",
            },
          },
          "Should not finish",
        ]).model,
        subagents: {
          sleeper: {
            description: "Sleeps durably.",
            model: createScriptedModel([
              { toolCall: { id: "nap-1", input: {}, name: "nap" } },
              "Woke up",
            ]).model,
            tools: {
              nap: defineResumableTool({
                description: "Nap.",
                inputSchema: z.object({}),
                onSteer: "keep",
                resume: () => ({ done: "rested" }),
                start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 10_000 } }),
              }),
            },
          },
        },
      },
      now: () => clock,
      sessionId: "cancel-parked-parent",
      storage,
    });

    const parked = await sleeper.send("Take a nap");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(11_000);

    const cancelled = await sleeper.cancel();
    expect(cancelled?.cancelled).toBe(true);
    expect(cancelled?.status).toBe("idle");
    expect(cancelled?.wakeAt).toBeUndefined();

    const childRecord = await sleeper.runtime.getRecord("cancel-parked-parent::sub::sub-cancel-1");
    expect(childRecord?.wakeAt).toBeUndefined();
    const childView = storedProjection(childRecord?.state).view;
    expect(childView.turns[childView.session.latestTurnId!]?.outcome).toBe("cancelled");
    expect(await sleeper.scanDueAlarms(20_000)).toEqual([]);

    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<string>();
    const runningStorage = memory();
    const active = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-cancel-2",
              input: { prompt: "Work" },
              name: "blocker",
            },
          },
          "Never",
        ]).model,
        subagents: {
          blocker: {
            description: "Blocks in tool.",
            model: createScriptedModel([
              { toolCall: { id: "hold-1", input: {}, name: "hold" } },
              "Done",
            ]).model,
            tools: {
              hold: defineTool({
                description: "Hold.",
                execute: async () => {
                  entered.resolve();
                  return await gate.promise;
                },
                inputSchema: z.object({}),
              }),
            },
          },
        },
      },
      sessionId: "cancel-live-parent",
      storage: runningStorage,
    });

    const sending = active.send("Start work");
    await entered.promise;
    await active.cancel();
    const liveResult = await sending;
    gate.resolve("late");
    expect(liveResult.cancelled).toBe(true);
    expect(liveResult.status).toBe("idle");

    const liveChild = await active.runtime.getRecord("cancel-live-parent::sub::sub-cancel-2");
    const liveChildView = storedProjection(liveChild?.state).view;
    expect(liveChildView.turns[liveChildView.session.latestTurnId!]?.outcome).toBe("cancelled");
  });

  it("supports parallel subagents with staggered sleeps and nested parent -> child -> grandchild delegation", async () => {
    let clock = 1_000;
    const parent = createScriptedModel([
      {
        toolCalls: [
          { id: "par-a", input: { prompt: "Task A" }, name: "alpha" },
          { id: "par-b", input: { prompt: "Task B" }, name: "beta" },
        ],
      },
      "Combined A and B.",
    ]);
    const alpha = createScriptedModel([
      { toolCall: { id: "a-nap", input: {}, name: "nap" } },
      "Alpha finished",
    ]);
    const beta = createScriptedModel([
      {
        toolCall: {
          id: "grand-1",
          input: { prompt: "Deep task" },
          name: "grandchild",
        },
        usage: { inputTokens: 25, outputTokens: 5 },
      },
      { text: "Beta wrapped grandchild", usage: { inputTokens: 15, outputTokens: 5 } },
    ]);
    const grandchild = createScriptedModel([
      {
        toolCall: { id: "g-nap", input: {}, name: "gnap" },
        usage: { inputTokens: 40, outputTokens: 10 },
      },
      { text: "Grandchild result", usage: { inputTokens: 20, outputTokens: 10 } },
    ]);

    const session = coreTestSession({
      agent: {
        model: parent.model,
        subagents: {
          alpha: {
            description: "Sleeps 3s.",
            model: alpha.model,
            tools: {
              nap: defineResumableTool({
                description: "Sleep 3s.",
                inputSchema: z.object({}),
                onSteer: "keep",
                resume: () => ({ done: "a-ok" }),
                start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 3_000 } }),
              }),
            },
          },
          beta: {
            description: "Delegates to grandchild.",
            model: beta.model,
            subagents: {
              grandchild: {
                description: "Sleeps 7s.",
                model: grandchild.model,
                tools: {
                  gnap: defineResumableTool({
                    description: "Sleep 7s.",
                    inputSchema: z.object({}),
                    onSteer: "keep",
                    resume: () => ({ done: "g-ok" }),
                    start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 7_000 } }),
                  }),
                },
              },
            },
          },
        },
      },
      now: () => clock,
      sessionId: "tree-parent",
    });

    const firstPark = await session.send("Run alpha and beta");
    expect(firstPark.status).toBe("parked");
    expect(firstPark.wakeAt).toBe(4_000);

    clock = 4_000;
    const secondPark = await session.wake();
    expect(secondPark?.status).toBe("parked");
    expect(secondPark?.wakeAt).toBe(8_000);

    clock = 8_000;
    const done = await session.wake();
    expect(done?.status).toBe("idle");
    expect(done?.settledTurn?.output).toBe("Combined A and B.");
    expect(JSON.stringify(parent.calls[1]?.prompt)).toContain("Alpha finished");
    expect(JSON.stringify(parent.calls[1]?.prompt)).toContain("Beta wrapped grandchild");

    const parentRecord = await session.runtime.getRecord("tree-parent");
    const parentUsage = storedProjection(parentRecord?.state).view.usage.total;
    expect(parentUsage.inputTokens).toBeGreaterThanOrEqual(100);
    expect(await session.runtime.getRecord("tree-parent::sub::par-b::sub::grand-1")).toBeDefined();
  });

  it("reuses persisted child output without re-running child when parent crashes before settling", async () => {
    let clock = 1_000;
    const disk = memory();
    let crashParentSettle = true;
    const flakyStorage: SessionStorage = {
      cas: async (key, version, value) => {
        if (
          crashParentSettle &&
          key === "session:crash-parent" &&
          value.includes("Child finished once")
        ) {
          crashParentSettle = false;
          throw new Error("parent crashed before settle");
        }
        return await disk.cas(key, version, value);
      },
      delete: (key) => disk.delete(key),
      get: (key) => disk.get(key),
      list: (prefix) => disk.list(prefix),
    };

    const childModel = createScriptedModel(["Child finished once"]);
    const makeParent = (storage: SessionStorage) =>
      coreTestSession({
        agent: {
          model: createScriptedModel((opts) =>
            JSON.stringify(opts.prompt).includes("Child finished once")
              ? "Recovered parent answer."
              : {
                  toolCall: {
                    id: "sub-crash-1",
                    input: { prompt: "Run once" },
                    name: "worker",
                  },
                },
          ).model,
          subagents: {
            worker: {
              description: "Runs once.",
              model: childModel.model,
            },
          },
        },
        now: () => clock,
        sessionId: "crash-parent",
        storage,
      });

    await expect(makeParent(flakyStorage).send("Go")).rejects.toThrow(
      "parent crashed before settle",
    );
    expect(childModel.callCount()).toBe(1);

    clock += 30_001;
    const recovered = await makeParent(disk).wake();
    expect(recovered?.status).toBe("idle");
    expect(recovered?.settledTurn?.output).toBe("Recovered parent answer.");
    expect(childModel.callCount()).toBe(1);
  });

  it("does not leak child publications into the parent onEvent callback", async () => {
    const publications: unknown[] = [];
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-obs-1",
              input: { prompt: "Say secret" },
              name: "worker",
            },
          },
          "PARENT-DONE",
        ]).model,
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel(["CHILD-ONLY-TEXT"]).model,
          },
        },
      },
      onEvent: (publication) => {
        publications.push(publication);
      },
      sessionId: "obs-parent",
    });

    const result = await session.send("Go");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toBe("PARENT-DONE");
    const events = publications.flatMap((pub) => (Array.isArray(pub) ? pub : [pub])) as {
      readonly type?: string;
      readonly data?: unknown;
    }[];
    expect(events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turn.settled")).toHaveLength(1);
    expect(
      events
        .filter((event) => event.type === "content.delta" || event.type === "content.completed")
        .map((event) => JSON.stringify(event)),
    ).not.toEqual(expect.arrayContaining([expect.stringContaining("CHILD-ONLY-TEXT")]));
  });

  const said = (opts: { readonly prompt: unknown }, marker: string) =>
    JSON.stringify(opts.prompt).includes(marker);
  const gatedWorker = (onRun: () => void) => ({
    description: "Worker with a gated tool.",
    model: createScriptedModel((opts) =>
      said(opts, "DANGER-RAN")
        ? "Worker finished: DANGER-RAN."
        : { toolCall: { id: "danger-1", input: {}, name: "danger" } },
    ).model,
    tools: {
      danger: defineTool({
        approval: () => "user-approval",
        description: "Dangerous.",
        execute: async () => {
          onRun();
          return "DANGER-RAN";
        },
        inputSchema: z.object({}),
      }),
    },
  });
  const delegating = (marker: string, final: string, id: string, target: string) =>
    createScriptedModel((opts) =>
      said(opts, marker)
        ? final
        : { toolCall: { id, input: { prompt: "Run dangerous tool" }, name: target } },
    ).model;

  it("relays a child approval to parent pending() and answer(), across a fresh session on the same storage", async () => {
    let ran = 0;
    const storage = memory();
    const open = () =>
      coreTestSession({
        agent: {
          model: delegating("Worker finished", "Parent final: worker finished.", "sub-1", "worker"),
          subagents: { worker: gatedWorker(() => (ran += 1)) },
        },
        sessionId: "approval-relay-parent",
        storage,
      });

    const first = open();
    const parked = await first.send("Try dangerous work");
    expect(parked.status).toBe("parked");
    const [relayed] = await first.pending();
    expect(relayed).toMatchObject({
      interactionId: expect.stringMatching(/^sub-1~/),
      request: { kind: "approval" },
      subject: { callId: "sub-1" },
    });
    expect(parked.openInteractionIds).toEqual([relayed!.interactionId]);
    expect(ran).toBe(0);

    const second = open();
    expect(await second.pending()).toEqual([relayed]);
    const finished = await second.answer(relayed!.interactionId, { optionId: "approve" });
    expect(finished.status).toBe("idle");
    expect(finished.settledTurn?.output).toBe("Parent final: worker finished.");
    expect(ran).toBe(1);
    expect(await second.pending()).toEqual([]);
    expect(await second.runtime.scanDueAlarms(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it("relays a grandchild approval through a nested child to the root", async () => {
    let ran = 0;
    const session = coreTestSession({
      agent: {
        model: delegating("Lead done", "Root final.", "root-call", "lead"),
        subagents: {
          lead: {
            description: "Delegates further.",
            model: delegating("Worker finished", "Lead done.", "lead-call", "worker"),
            subagents: { worker: gatedWorker(() => (ran += 1)) },
          },
        },
      },
      sessionId: "nested-relay",
    });

    expect((await session.send("Go")).status).toBe("parked");
    const [relayed] = await session.pending();
    expect(relayed).toMatchObject({
      interactionId: expect.stringMatching(/^root-call~lead-call~/),
      request: { kind: "approval" },
    });
    const finished = await session.answer(relayed!.interactionId, { optionId: "approve" });
    expect(finished.settledTurn?.output).toBe("Root final.");
    expect(ran).toBe(1);
    expect(await session.pending()).toEqual([]);
  });

  it("cancels a child that awaits approval and withdraws the relayed request", async () => {
    let ran = 0;
    const session = coreTestSession({
      agent: {
        model: delegating("Worker finished", "Never.", "sub-1", "worker"),
        subagents: { worker: gatedWorker(() => (ran += 1)) },
      },
      sessionId: "cancel-relay",
    });

    expect((await session.send("Go")).status).toBe("parked");
    expect(await session.pending()).toHaveLength(1);
    const cancelled = await session.cancel();
    expect(cancelled?.status).toBe("idle");
    expect(await session.pending()).toEqual([]);
    const child = storedProjection(
      (await session.runtime.getRecord("cancel-relay::sub::sub-1"))?.state,
    ).view;
    expect(child.turns[child.session.latestTurnId!]?.outcome).toBe("cancelled");
    expect(ran).toBe(0);
  });

  it("relays ctx.ask() from a subagent's durable tool and memoizes the answer", async () => {
    let asked = 0;
    const session = coreTestSession({
      agent: {
        model: delegating("Region is", "Parent final.", "sub-ask", "worker"),
        subagents: {
          worker: {
            description: "Asks for a region.",
            model: createScriptedModel((opts) =>
              said(opts, "eu-west")
                ? "Region is eu-west."
                : { toolCall: { id: "pick-1", input: {}, name: "pick_region" } },
            ).model,
            tools: {
              pick_region: defineResumableTool({
                description: "Ask for a region.",
                inputSchema: z.object({}),
                onSteer: "keep",
                resume: (_state, event) => ({
                  done: { region: event.kind === "answer" ? (event.answer.text ?? "") : "" },
                }),
                start: () => {
                  asked += 1;
                  return { state: null, wait: { ask: { prompt: "Which region?" } } };
                },
              }),
            },
          },
        },
      },
      sessionId: "ask-relay",
    });

    expect((await session.send("Pick a region")).status).toBe("parked");
    const [question] = await session.pending();
    expect(question).toMatchObject({
      interactionId: "sub-ask~turn_0:pick-1:ask:0",
      request: { allowFreeform: true, kind: "question", prompt: "Which region?" },
    });
    const finished = await session.answer(question!.interactionId, { text: "eu-west" });
    expect(finished.settledTurn?.output).toBe("Parent final.");
    expect(asked).toBe(1);
    expect(await session.pending()).toEqual([]);
  });

  const napper = () => ({
    description: "Naps durably.",
    model: createScriptedModel([{ toolCall: { id: "nap-1", input: {}, name: "nap" } }, "Rested."])
      .model,
    tools: {
      nap: defineResumableTool({
        description: "Nap.",
        inputSchema: z.object({}),
        onSteer: "keep",
        resume: () => ({ done: "rested" }),
        start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 60_000 } }),
      }),
    },
  });
  const latestOutcome = async (
    session: { runtime: { getRecord: (id: string) => Promise<{ state?: unknown } | undefined> } },
    id: string,
  ) => {
    const view = storedProjection(
      ((await session.runtime.getRecord(id))?.state ?? undefined) as never,
    ).view;
    return view.turns[view.session.latestTurnId!]?.outcome;
  };

  it("runs a background subagent, returns a receipt, and collects its result and usage with task_wait", async () => {
    const storage = memory();
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-1",
          input: { background: true, prompt: "Count" },
          name: "worker",
        },
      },
      { toolCall: { id: "wait-1", input: {}, name: "eve__task_wait" } },
      "Parent final: 7.",
    ]);
    const session = coreTestSession({
      agent: {
        model: parent.model,
        subagents: {
          worker: {
            description: "Counts.",
            model: createScriptedModel([
              { text: "Worker report: 7.", usage: { inputTokens: 50, outputTokens: 5 } },
            ]).model,
          },
        },
      },
      sessionId: "bg-parent",
      storage,
    });

    const result = await session.send("Count in the background");
    expect(result.settledTurn?.output).toBe("Parent final: 7.");
    expect(JSON.stringify(parent.calls[1]?.prompt)).toContain("Task bg-1 started.");
    expect(JSON.stringify(parent.calls[2]?.prompt)).toContain("Worker report: 7.");
    expect(await storage.get("tasks:bg-parent")).toBeUndefined();
    const bgRec = await session.runtime.getRecord("bg-parent");
    expect(storedProjection(bgRec?.state).view.tasks["bg-1"]?.status).toBe("ended");
    const total = storedProjection(bgRec?.state).view.usage.total;
    expect(total.inputTokens).toBeGreaterThanOrEqual(50);
  });

  it("stops background subagents with task_cancel, cancel(), and end()", async () => {
    const make = (sessionId: string, script: Parameters<typeof createScriptedModel>[0]) =>
      coreTestSession({
        agent: {
          model: createScriptedModel(script).model,
          subagents: { napper: napper() },
        },
        now: () => 1_000,
        sessionId,
      });
    const launch = {
      toolCall: {
        id: "bg-nap",
        input: { background: true, prompt: "Nap" },
        name: "napper",
      },
    };

    const cancelling = make("bg-cancel", [
      launch,
      { toolCall: { id: "cancel-1", input: { taskId: "bg-nap" }, name: "eve__task_cancel" } },
      "Stopped the nap.",
    ]);
    const cancelled = await cancelling.send("Nap then stop");
    expect(cancelled.settledTurn?.output).toBe("Stopped the nap.");
    expect(await latestOutcome(cancelling, "bg-cancel::sub::bg-nap")).toBe("cancelled");

    const stopping = make("bg-stop", [launch, "Napping in the background."]);
    expect((await stopping.send("Nap")).settledTurn?.output).toBe("Napping in the background.");
    expect((await stopping.cancel())?.status).not.toBe("running");
    expect(await latestOutcome(stopping, "bg-stop::sub::bg-nap")).toBe("cancelled");

    const ending = make("bg-end", [launch, "Napping in the background."]);
    expect((await ending.send("Nap")).settledTurn?.output).toBe("Napping in the background.");
    await ending.end();
    expect(await latestOutcome(ending, "bg-end::sub::bg-nap")).toBe("cancelled");
  });

  it("surfaces a background child's approval in pending() and routes answer() straight to it", async () => {
    let ran = 0;
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-gate",
          input: { background: true, prompt: "Run dangerous tool" },
          name: "worker",
        },
      },
      "Working on it.",
      { toolCall: { id: "wait-gate", input: {}, name: "eve__task_wait" } },
      "Parent final: worker finished.",
    ]);
    const session = coreTestSession({
      agent: {
        model: parent.model,
        subagents: { worker: gatedWorker(() => (ran += 1)) },
      },
      sessionId: "bg-relay",
    });

    expect((await session.send("Start")).settledTurn?.output).toBe("Working on it.");
    await expect.poll(async () => (await session.pending()).length).toBe(1);
    const [request] = await session.pending();
    expect(request?.request.kind).toBe("approval");
    const answered = await session.answer(request!.interactionId, { optionId: "approve" });
    expect(answered.sessionId).toBe("bg-relay::sub::bg-gate");
    expect(ran).toBe(1);
    const collected = await session.send("Is it done?");
    expect(collected.settledTurn?.output).toBe("Parent final: worker finished.");
    expect(JSON.stringify(parent.calls[3]?.prompt)).toContain("Worker finished: DANGER-RAN.");
  });

  it("lists a background grandchild's approval once in pending() when a background child launched it", async () => {
    let ran = 0;
    const launch = (id: string, target: string) => ({
      toolCall: {
        id,
        input: { background: true, prompt: "Run dangerous tool" },
        name: target,
      },
    });
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([launch("bg-lead", "lead"), "Lead started."]).model,
        subagents: {
          lead: {
            description: "Background lead.",
            model: createScriptedModel([launch("bg-worker", "worker"), "Worker started."]).model,
            subagents: { worker: gatedWorker(() => (ran += 1)) },
          },
        },
      },
      sessionId: "bg-nested",
    });

    expect((await session.send("Start")).settledTurn?.output).toBe("Lead started.");
    await expect.poll(async () => (await session.pending()).length > 0).toBe(true);
    const requests = await session.pending();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.request.kind).toBe("approval");
    const answered = await session.answer(requests[0]!.interactionId, { optionId: "approve" });
    expect(answered.sessionId).toBe("bg-nested::sub::bg-lead::sub::bg-worker");
    expect(ran).toBe(1);
    expect(await session.pending()).toEqual([]);
  });

  it("surfaces a sleeping background subagent in scanDueAlarms and finishes it on wake()", async () => {
    let clock = 1_000;
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "bg-nap",
              input: { background: true, prompt: "Nap" },
              name: "napper",
            },
          },
          "Napping in the background.",
          { toolCall: { id: "wait-nap", input: {}, name: "eve__task_wait" } },
          "All rested.",
        ]).model,
        subagents: { napper: napper() },
      },
      now: () => clock,
      sessionId: "bg-sleep",
    });

    expect((await session.send("Start nap")).settledTurn?.output).toBe(
      "Napping in the background.",
    );
    await expect.poll(async () => await session.scanDueAlarms(61_000)).toEqual(["bg-sleep"]);
    expect(await session.scanDueAlarms(60_999)).toEqual([]);

    clock = 61_000;
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    expect(woke?.settledTurn?.output).toBe("Rested.");
    expect(await session.scanDueAlarms(1_000_000)).toEqual([]);
    expect(await latestOutcome(session, "bg-sleep::sub::bg-nap")).toBe("completed");
    expect((await session.send("Check nap")).settledTurn?.output).toBe("All rested.");
  });

  it("collects a completed background task in a later parent turn without re-running the child", async () => {
    const worker = createScriptedModel(["Computed once."]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-once",
          input: { background: true, prompt: "Compute once" },
          name: "worker",
        },
      },
      "Started background job.",
      { toolCall: { id: "wait-later", input: {}, name: "eve__task_wait" } },
      "Collected: Computed once.",
    ]);
    const session = coreTestSession({
      agent: {
        model: parent.model,
        subagents: {
          worker: {
            description: "Worker.",
            model: worker.model,
          },
        },
      },
      sessionId: "bg-later-turn",
    });

    expect((await session.send("Turn 1")).settledTurn?.output).toBe("Started background job.");
    await expect
      .poll(async () => await latestOutcome(session, "bg-later-turn::sub::bg-once"))
      .toBe("completed");
    expect(worker.calls).toHaveLength(1);

    expect((await session.send("Turn 2")).settledTurn?.output).toBe("Collected: Computed once.");
    expect(worker.calls).toHaveLength(1);
  });

  it("wakes a sleeping background grandchild launched by a foreground child that already returned", async () => {
    let clock = 1_000;
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "lead-call",
              input: { prompt: "Start napper in background" },
              name: "lead",
            },
          },
          "Lead returned.",
        ]).model,
        subagents: {
          lead: {
            description: "Foreground lead.",
            model: createScriptedModel([
              {
                toolCall: {
                  id: "grand-nap",
                  input: { background: true, prompt: "Nap" },
                  name: "napper",
                },
              },
              "Napper launched.",
            ]).model,
            subagents: {
              napper: {
                description: "Sleeping grandchild.",
                model: createScriptedModel([
                  { toolCall: { id: "nap-1", input: {}, name: "nap" } },
                  "Grandchild rested.",
                ]).model,
                tools: {
                  nap: defineResumableTool({
                    description: "Sleep.",
                    inputSchema: z.object({}),
                    onSteer: "keep",
                    resume: () => ({ done: { ok: true } }),
                    start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 60_000 } }),
                  }),
                },
              },
            },
          },
        },
      },
      now: () => clock,
      sessionId: "fg-bg-root",
    });

    expect((await session.send("Go")).settledTurn?.output).toBe("Lead returned.");
    await expect.poll(async () => await session.scanDueAlarms(61_000)).toEqual(["fg-bg-root"]);

    clock = 61_000;
    const woke = await session.wake();
    expect(woke?.settledTurn?.output).toBe("Grandchild rested.");
    expect(await session.scanDueAlarms(1_000_000)).toEqual([]);
  });

  it("starts a core subagent continuation from the call input without an ambient session", () => {
    const stack = stackOf([
      {
        harness: subagentsHarness({
          worker: {
            description: "Worker.",
            model: createScriptedModel(["ok"]).model,
          },
        }),
        label: "subagents",
      },
    ]);
    const driver = createResumableToolDriver();
    const def = stack.layers
      .flatMap((l) => [...(l.staticTools?.entries() ?? [])])
      .find(([k]) => k === "worker")?.[1].definition;

    expect(
      driver.start!({
        callId: "call-no-parent",
        definition: def,
        event: { sequence: 1, stepIndex: 0, turnId: "turn_0" },
        input: { prompt: "hi" },
        toolName: "worker",
      }),
    ).toMatchObject({
      callId: "call-no-parent",
      kind: BUILTIN_DURABLE_CONTINUATION_KIND,
      onSteer: "cancel",
      state: { input: { prompt: "hi" }, toolName: "worker", turnId: "turn_0" },
      version: 1,
    });
  });

  it("hides availableInSubagents: false tools (direct and deferred) inside child subagents", async () => {
    const executed: string[] = [];
    const rootOnlyTools = {
      root_deferred: defineTool({
        availableInSubagents: false,
        deferred: true,
        description: "Deferred root-only tool.",
        execute: async () => {
          executed.push("root_deferred");
          return "secret-deferred";
        },
        inputSchema: z.object({}),
      }),
      root_direct: defineTool({
        availableInSubagents: false,
        description: "Direct root-only tool.",
        execute: async () => {
          executed.push("root_direct");
          return "secret-direct";
        },
        inputSchema: z.object({}),
      }),
    };
    const childCalls: string[] = [];
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-root-only",
              input: { prompt: "Try calling root_direct" },
              name: "worker",
            },
          },
          "Parent done.",
        ]).model,
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel((opts) => {
              childCalls.push(JSON.stringify(opts.tools ?? []));
              return opts.prompt.some((m) => m.role === "tool")
                ? "Child finished."
                : { toolCall: { id: "c-root-1", input: {}, name: "root_direct" } };
            }).model,
            tools: rootOnlyTools,
          },
        },
        tools: rootOnlyTools,
      },
      sessionId: "root-only-parent",
    });

    const result = await session.send("Delegate");
    expect(result.status).toBe("idle");
    expect(executed).toEqual([]);
    expect(childCalls[0]).not.toContain("root_direct");
    expect(childCalls[0]).not.toContain("root_deferred");
    const childRecord = await session.runtime.getRecord("root-only-parent::sub::sub-root-only");
    expect(childRecord?.rootSessionId).toBe("root-only-parent");
  });

  it("charges incurred child token usage to the parent budget when cancelling a sleeping subagent", async () => {
    let clock = 1_000;
    const sleep = createDurableSleepTool();
    const session = coreTestSession({
      agent: {
        limits: { sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100 },
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-cancel-usage",
              input: { prompt: "Work and sleep" },
              name: "worker",
            },
          },
          "Should not run after budget exceeded",
        ]).model,
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel([
              {
                toolCall: { id: "nap-1", input: { ms: 10_000 }, name: "sleep" },
                usage: { inputTokens: 80, outputTokens: 40 },
              },
              "Never reached",
            ]).model,
            tools: { sleep: sleep.tool },
          },
        },
      },
      capabilities: { requestInput: false },
      now: () => clock,
      sessionId: "cancel-usage-parent",
    });

    const parked = await session.send("Start sleeping worker");
    expect(parked.status).toBe("parked");

    const cancelled = await session.cancel();
    expect(cancelled?.status).toBe("idle");
    const parentRecord = await session.runtime.getRecord("cancel-usage-parent");
    const total = storedProjection(parentRecord?.state).view.usage.total;
    expect((total.inputTokens ?? 0) + (total.outputTokens ?? 0)).toBeGreaterThanOrEqual(120);
  });

  it("rejects waking a child subagent session directly on the parent runtime", async () => {
    let clock = 1_000;
    const sleep = createDurableSleepTool();
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-wake-guard",
              input: { prompt: "Sleep" },
              name: "worker",
            },
          },
          "Done",
        ]).model,
        name: "root-agent",
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel([
              { toolCall: { id: "nap-2", input: { ms: 5_000 }, name: "sleep" } },
              "Woke",
            ]).model,
            tools: { sleep: sleep.tool },
          },
        },
      },
      now: () => clock,
      sessionId: "wake-guard-parent",
    });

    await session.send("Nap");
    clock = 7_000;
    await expect(session.runtime.wake("wake-guard-parent::sub::sub-wake-guard")).rejects.toThrow(
      "Cannot wake subagent session",
    );
  });

  it("preserves guarded child call name and input on relayed subagent approvals", async () => {
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-origin-1",
              input: { prompt: "Delete prod DB" },
              name: "worker",
            },
          },
          "All done.",
        ]).model,
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel([
              {
                toolCall: {
                  id: "child-danger-1",
                  input: { target: "prod-db" },
                  name: "destroy",
                },
              },
              "Destroyed.",
            ]).model,
            tools: {
              destroy: defineTool({
                approval: () => "user-approval",
                description: "Destroy a database.",
                execute: async ({ target }: { readonly target: string }) => ({ destroyed: target }),
                inputSchema: z.object({ target: z.string() }),
              }),
            },
          },
        },
      },
      sessionId: "origin-parent",
    });

    const parked = await session.send("Go");
    expect(parked.status).toBe("parked");
    const [pending] = await session.pending();
    expect(pending?.origin?.call).toEqual({
      callId: "child-danger-1",
      input: { target: "prod-db" },
      name: "destroy",
    });

    const resumed = await session.answer(pending!.interactionId, { optionId: "approve" });
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("All done.");
  });

  const askingWorker = (label: string, answersByChild: Map<string, string>) => ({
    description: `Worker ${label}.`,
    model: createScriptedModel([
      { toolCall: { id: "same-call-id", input: { label }, name: "prompt_user" } },
      `${label} finished.`,
    ]).model,
    tools: {
      prompt_user: defineResumableTool<{ readonly label: string }, { readonly who: string }>({
        description: "Ask user.",
        inputSchema: z.object({ label: z.string() }),
        onSteer: "keep",
        resume: ({ who }, event) => {
          const text = event.kind === "answer" ? (event.answer.text ?? "") : "";
          answersByChild.set(who, text);
          return { done: { answered: text } };
        },
        start: ({ label: who }) => ({
          state: { who },
          wait: { ask: { allowFreeform: true, prompt: `Question from ${who}?` } },
        }),
      }),
    },
  });
  const launchBoth = {
    toolCalls: [
      {
        id: "bg-a",
        input: { background: true, prompt: "Ask A" },
        name: "workerA",
      },
      {
        id: "bg-b",
        input: { background: true, prompt: "Ask B" },
        name: "workerB",
      },
    ],
  };
  const idsByAsker = (rows: readonly { interactionId: string; request: { prompt: string } }[]) =>
    Object.fromEntries(rows.map((row) => [row.request.prompt, row.interactionId]));

  it("namespaces colliding background child ctx.ask() IDs and routes answers to the intended child", async () => {
    const answersByChild = new Map<string, string>();
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([launchBoth, "Launched both."]).model,
        subagents: {
          workerA: askingWorker("A", answersByChild),
          workerB: askingWorker("B", answersByChild),
        },
      },
      sessionId: "bg-ask-collision",
    });

    await session.send("Launch both");
    let asks = await session.pending();
    for (let i = 0; i < 40 && asks.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      asks = await session.pending();
    }
    expect(asks).toHaveLength(2);
    expect(new Set(asks.map((row) => row.interactionId)).size).toBe(2);
    const askA = asks.find((row) => row.request.prompt.includes("from A"))!;
    const askB = asks.find((row) => row.request.prompt.includes("from B"))!;

    await session.answer(askB.interactionId, { text: "secret-for-B" });
    await session.answer(askA.interactionId, { text: "secret-for-A" });
    expect(answersByChild.get("A")).toBe("secret-for-A");
    expect(answersByChild.get("B")).toBe("secret-for-B");
  });

  it("keeps each background question's id stable while task_wait mirrors it, and routes that id", async () => {
    const answersByChild = new Map<string, string>();
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          launchBoth,
          "Launched both.",
          { toolCall: { id: "w1", input: {}, name: "eve__task_wait" } },
          "Parent final.",
        ]).model,
        subagents: {
          workerA: askingWorker("A", answersByChild),
          workerB: askingWorker("B", answersByChild),
        },
      },
      sessionId: "bg-ask-wait",
    });
    const expected = {
      "Question from A?": "bg-a~turn_0:same-call-id:ask:0",
      "Question from B?": "bg-b~turn_0:same-call-id:ask:0",
    };

    await session.send("Launch both");
    await expect.poll(async () => idsByAsker(await session.pending())).toEqual(expected);
    expect((await session.send("Wait for A")).status).toBe("parked");
    expect(idsByAsker(await session.pending())).toEqual(expected);

    const finished = await session.answer(expected["Question from A?"], { text: "secret-for-A" });
    expect(finished.sessionId).toBe("bg-ask-wait");
    expect(finished.settledTurn?.output).toBe("Parent final.");
    expect(answersByChild.get("A")).toBe("secret-for-A");
    expect(answersByChild.has("B")).toBe(false);
    expect(idsByAsker(await session.pending())).toEqual({
      "Question from B?": expected["Question from B?"],
    });
  });

  it("re-mirrors a background question under a fresh internal id when a steer re-waits in the same turn", async () => {
    const answersByChild = new Map<string, string>();
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          launchBoth,
          "Launched both.",
          { toolCall: { id: "w1", input: {}, name: "eve__task_wait" } },
          { toolCall: { id: "w2", input: {}, name: "eve__task_wait" } },
          "Parent final.",
        ]).model,
        subagents: {
          workerA: askingWorker("A", answersByChild),
          workerB: askingWorker("B", answersByChild),
        },
      },
      sessionId: "bg-ask-rewait",
    });

    await session.send("Launch both");
    await expect.poll(async () => (await session.pending()).length).toBe(2);
    expect((await session.send("Wait for A")).status).toBe("parked");
    expect((await session.send("Wait for A again")).status).toBe("parked");
    const parent = storedProjection((await session.runtime.getRecord("bg-ask-rewait"))?.state).view;
    expect(
      Object.values(parent.interactions).map(({ interactionId, status }) => [
        interactionId,
        status,
      ]),
    ).toEqual([
      ["w1~turn_0:same-call-id:ask:0", "settled"],
      ["w2~turn_0:same-call-id:ask:0", "open"],
    ]);
    expect(idsByAsker(await session.pending())["Question from A?"]).toBe(
      "bg-a~turn_0:same-call-id:ask:0",
    );

    const finished = await session.answer("bg-a~turn_0:same-call-id:ask:0", {
      text: "secret-for-A",
    });
    expect(finished.settledTurn?.output).toBe("Parent final.");
    expect(answersByChild.get("A")).toBe("secret-for-A");
  });

  it("namespaces same-id background questions launched by distinct foreground children", async () => {
    const answersByChild = new Map<string, string>();
    const lead = (label: string) => ({
      description: `Lead ${label}.`,
      model: createScriptedModel([
        {
          toolCall: {
            id: "bg-0",
            input: { background: true, prompt: "Ask" },
            name: "worker",
          },
        },
        `Lead ${label} launched.`,
      ]).model,
      subagents: { worker: askingWorker(label, answersByChild) },
    });
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          {
            toolCalls: [
              { id: "fg-a", input: { prompt: "Lead" }, name: "leadA" },
              { id: "fg-b", input: { prompt: "Lead" }, name: "leadB" },
            ],
          },
          "Both leads returned.",
        ]).model,
        subagents: { leadA: lead("A"), leadB: lead("B") },
      },
      sessionId: "fg-bg-collision",
    });

    expect((await session.send("Go")).settledTurn?.output).toBe("Both leads returned.");
    await expect.poll(async () => (await session.pending()).length).toBe(2);
    expect(idsByAsker(await session.pending())).toEqual({
      "Question from A?": "fg-a~bg-0~turn_0:same-call-id:ask:0",
      "Question from B?": "fg-b~bg-0~turn_0:same-call-id:ask:0",
    });

    const answeredB = await session.answer("fg-b~bg-0~turn_0:same-call-id:ask:0", {
      text: "secret-for-B",
    });
    expect(answeredB.sessionId).toBe("fg-bg-collision::sub::fg-b::sub::bg-0");
    expect(Object.fromEntries(answersByChild)).toEqual({ B: "secret-for-B" });
    const answeredA = await session.answer("fg-a~bg-0~turn_0:same-call-id:ask:0", {
      text: "secret-for-A",
    });
    expect(answeredA.sessionId).toBe("fg-bg-collision::sub::fg-a::sub::bg-0");
    expect(Object.fromEntries(answersByChild)).toEqual({ A: "secret-for-A", B: "secret-for-B" });
    expect(await session.pending()).toEqual([]);
  });

  it("keeps an earlier background task when a later turn launches another with the same call id", async () => {
    const answersByChild = new Map<string, string>();
    const launch = (target: string) => ({
      toolCall: {
        id: "call_0",
        input: { background: true, prompt: `Ask ${target}` },
        name: target,
      },
    });
    const session = coreTestSession({
      agent: {
        model: createScriptedModel([
          launch("workerA"),
          "Launched A.",
          launch("workerB"),
          "Launched B.",
        ]).model,
        subagents: {
          workerA: askingWorker("A", answersByChild),
          workerB: askingWorker("B", answersByChild),
        },
      },
      sessionId: "bg-reused-call",
    });

    expect((await session.send("Launch A")).settledTurn?.output).toBe("Launched A.");
    await expect.poll(async () => (await session.pending()).length).toBe(1);
    await session.clear();
    expect((await session.send("Launch B")).settledTurn?.output).toBe("Launched B.");
    await expect.poll(async () => (await session.pending()).length).toBe(2);

    const asks = idsByAsker(await session.pending());
    expect(new Set(Object.values(asks)).size).toBe(2);
    const answeredB = await session.answer(asks["Question from B?"]!, { text: "secret-for-B" });
    const answeredA = await session.answer(asks["Question from A?"]!, { text: "secret-for-A" });
    expect(answeredA.sessionId).toBe("bg-reused-call::sub::call_0");
    expect(answeredB.sessionId).not.toBe(answeredA.sessionId);
    expect(answeredA.settledTurn?.output).toBe("A finished.");
    expect(answeredB.settledTurn?.output).toBe("B finished.");
    expect(Object.fromEntries(answersByChild)).toEqual({ A: "secret-for-A", B: "secret-for-B" });
    expect(await session.pending()).toEqual([]);
  });

  it("returns a background child's runtime failure from task_wait without re-running the child", async () => {
    const disk = memory();
    let failChild = true;
    const storage: SessionStorage = {
      cas: async (key, version, value) => {
        if (failChild && key === "session:bg-fail::sub::bg-x") {
          failChild = false;
          throw new Error("child storage offline");
        }
        return await disk.cas(key, version, value);
      },
      delete: (key) => disk.delete(key),
      get: (key) => disk.get(key),
      list: (prefix) => disk.list(prefix),
    };
    const worker = createScriptedModel(["Worker done."]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-x",
          input: { background: true, prompt: "Work" },
          name: "worker",
        },
      },
      "Launched.",
      { toolCall: { id: "wait-x", input: {}, name: "eve__task_wait" } },
      "Reported the failure.",
    ]);
    const session = coreTestSession({
      agent: {
        model: parent.model,
        subagents: {
          worker: {
            description: "Works.",
            model: worker.model,
          },
        },
      },
      sessionId: "bg-fail",
      storage,
    });

    expect((await session.send("Start")).settledTurn?.output).toBe("Launched.");
    await expect
      .poll(
        async () =>
          readChildSessionsState((await session.runtime.getRecord("bg-fail"))?.state)["bg-x"]
            ?.error,
      )
      .toBe("child storage offline");
    expect(await disk.get("tasks:bg-fail")).toBeUndefined();
    const collected = await session.send("Collect");
    expect(collected.settledTurn?.output).toBe("Reported the failure.");
    expect(JSON.stringify(parent.calls[3]?.prompt)).toContain("child storage offline");
    expect(worker.callCount()).toBe(0);
  });

  it("ignores a second answer to a relayed question without re-running the gated tool", async () => {
    let ran = 0;
    const parent = createScriptedModel((opts) =>
      said(opts, "Worker finished")
        ? "Parent final."
        : {
            toolCall: {
              id: "sub-twice",
              input: { prompt: "Run dangerous tool" },
              name: "worker",
            },
          },
    );
    const session = coreTestSession({
      agent: {
        model: parent.model,
        subagents: { worker: gatedWorker(() => (ran += 1)) },
      },
      sessionId: "double-answer",
    });

    expect((await session.send("Go")).status).toBe("parked");
    const [relayed] = await session.pending();
    const answers = await Promise.all([
      session.answer(relayed!.interactionId, { optionId: "approve" }),
      session.answer(relayed!.interactionId, { optionId: "approve" }),
    ]);
    expect(answers.map((answer) => answer.settledTurn?.output)).toEqual([
      "Parent final.",
      "Parent final.",
    ]);
    expect(parent.callCount()).toBe(2);
    expect(ran).toBe(1);
    expect(await session.pending()).toEqual([]);
  });

  it("treats an answer that lands after the child was cancelled as new parent input, not an approval", async () => {
    let ran = 0;
    const session = coreTestSession({
      agent: {
        model: createScriptedModel((opts) =>
          said(opts, "earlier interactive prompt")
            ? "Noted the late answer."
            : {
                toolCall: {
                  id: "sub-late",
                  input: { prompt: "Run dangerous tool" },
                  name: "worker",
                },
              },
        ).model,
        subagents: { worker: gatedWorker(() => (ran += 1)) },
      },
      sessionId: "late-answer",
    });

    expect((await session.send("Go")).status).toBe("parked");
    const [relayed] = await session.pending();
    expect((await session.cancel())?.status).toBe("idle");
    const late = await session.answer(relayed!.interactionId, { optionId: "approve" });
    expect(late.settledTurn?.output).toBe("Noted the late answer.");
    expect(ran).toBe(0);
    expect(await latestOutcome(session, "late-answer::sub::sub-late")).toBe("cancelled");
    expect(await session.pending()).toEqual([]);
  });

  it("enforces parent limits.sessionUsage against uncollected background subagent spend", async () => {
    const parentCalls = createScriptedModel([
      {
        toolCall: {
          id: "bg-spend-1",
          input: { background: true, prompt: "Spend tokens" },
          name: "worker",
        },
      },
      "Launched in background.",
      "Should not run after background budget exceeded.",
    ]);
    const session = coreTestSession({
      agent: {
        limits: { sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100 },
        model: parentCalls.model,
        subagents: {
          worker: {
            description: "Expensive worker.",
            model: createScriptedModel([
              { text: "Spent lots.", usage: { inputTokens: 80, outputTokens: 40 } },
            ]).model,
          },
        },
      },
      capabilities: { requestInput: false },
      sessionId: "bg-budget-parent",
    });

    await session.send("Start background work");
    for (let i = 0; i < 40; i += 1) {
      const child = await session.runtime.getRecord("bg-budget-parent::sub::bg-spend-1");
      const childUsage = child?.state ? storedProjection(child.state).view.usage.total : undefined;
      if (childUsage && childUsage.inputTokens + childUsage.outputTokens >= 120) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const blocked = await session.send("Try another turn without task_wait");
    expect(blocked.exit?.kind).toBe("ended");
    expect(parentCalls.callCount()).toBe(2);
  });

  it("stops a sleeping background task instead of waking it once the parent ends on its budget", async () => {
    let clock = 1_000;
    let resumed = 0;
    const session = coreTestSession({
      agent: {
        limits: { sessionUsage: ({ total }) => total.inputTokens >= 100 },
        model: createScriptedModel([
          {
            toolCall: {
              id: "bg-nap",
              input: { background: true, prompt: "Nap" },
              name: "napper",
            },
            usage: { inputTokens: 10, outputTokens: 1 },
          },
          { text: "Launched.", usage: { inputTokens: 200, outputTokens: 1 } },
          "Should not run after the budget ended the session.",
        ]).model,
        subagents: {
          napper: {
            description: "Naps durably.",
            model: createScriptedModel([
              { toolCall: { id: "nap-1", input: {}, name: "nap" } },
              "Rested.",
            ]).model,
            tools: {
              nap: defineResumableTool({
                description: "Sleep.",
                inputSchema: z.object({}),
                onSteer: "keep",
                resume: () => {
                  resumed += 1;
                  return { done: { ok: true } };
                },
                start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 60_000 } }),
              }),
            },
          },
        },
      },
      capabilities: { requestInput: false },
      now: () => clock,
      sessionId: "bg-budget-ended",
    });

    expect((await session.send("Start nap")).settledTurn?.output).toBe("Launched.");
    await expect.poll(async () => await session.scanDueAlarms(61_000)).toEqual(["bg-budget-ended"]);
    expect((await session.send("Anything else?")).exit?.kind).toBe("ended");

    clock = 61_000;
    expect(await session.scanDueAlarms(61_000)).toEqual([]);
    expect((await session.wake())?.sessionId).not.toBe("bg-budget-ended::sub::bg-nap");
    expect(resumed).toBe(0);
    expect(await latestOutcome(session, "bg-budget-ended::sub::bg-nap")).toBe("cancelled");
    expect(
      (await session.runtime.getRecord("bg-budget-ended::sub::bg-nap"))?.wakeAt,
    ).toBeUndefined();
  });

  it("refuses to mark a reopened root ended while a background task is still running in another runtime", async () => {
    const storage = memory();
    let releaseChild!: () => void;
    const childGate = new Promise<string>((resolve) => {
      releaseChild = () => resolve("child finished");
    });
    const makeAgent = () => ({
      model: createScriptedModel([
        {
          toolCall: {
            id: "bg-remote-1",
            input: { background: true, prompt: "Hold open" },
            name: "worker",
          },
        },
        { toolCall: { id: "confirm-1", input: {}, name: "confirm" } },
        "Launched.",
      ]).model,
      tools: {
        confirm: defineResumableTool({
          description: "Confirm with the user.",
          inputSchema: z.object({}),
          onSteer: "keep",
          resume: (_state, event) => ({
            done: event.kind === "answer" ? (event.answer.text ?? "") : "",
          }),
          start: () => ({ state: null, wait: { ask: { prompt: "Keep going?" } } }),
        }),
      },
      subagents: {
        worker: {
          description: "Slow worker.",
          model: createScriptedModel([() => childGate]).model,
        },
      },
    });
    const sessionA = coreTestSession({
      agent: makeAgent(),
      leaseMs: 60_000,
      sessionId: "remote-end-parent",
      storage,
    });
    expect((await sessionA.send("Launch slow background work")).status).toBe("parked");
    for (let i = 0; i < 40; i += 1) {
      const childRec = await sessionA.runtime.getRecord("remote-end-parent::sub::bg-remote-1");
      if (childRec?.ownerId !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const sessionB = coreTestSession({
      agent: makeAgent(),
      leaseMs: 60_000,
      sessionId: "remote-end-parent",
      storage,
    });
    const attemptedEnd = await sessionB.end("stop");
    expect(attemptedEnd.status).toBe("running");
    expect(attemptedEnd.exit).toBeUndefined();
    expect(attemptedEnd.openInteractionIds).toEqual(["turn_0:confirm-1:ask:0"]);

    const childRec = await sessionB.runtime.getRecord("remote-end-parent::sub::bg-remote-1");
    expect(childRec?.cancelRequested).toBe(true);
    const cancelled = await sessionB.cancel();
    expect(cancelled?.cancelled).toBe(true);
    expect(cancelled?.status).toBe("running");
    releaseChild();
  });

  it("stops a parked background task the moment its parent ends on limits.sessionUsage and never wakes it again", async () => {
    let clock = 1_000;
    const worker = createScriptedModel([
      {
        toolCall: { id: "nap-1", input: { ms: 60_000 }, name: "sleep" },
        usage: { inputTokens: 80, outputTokens: 40 },
      },
      "Rested.",
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-nap",
          input: { background: true, prompt: "Nap for a minute" },
          name: "napper",
        },
      },
      "Napping in the background.",
      "Should not run after the budget ended the session.",
    ]);
    const session = coreTestSession({
      agent: {
        limits: { sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100 },
        model: parent.model,
        subagents: {
          napper: {
            description: "Naps durably.",
            model: worker.model,
            tools: { sleep: createDurableSleepTool().tool },
          },
        },
      },
      capabilities: { requestInput: false },
      now: () => clock,
      sessionId: "ended-parent",
    });
    const childId = "ended-parent::sub::bg-nap";
    await session.send("Start the nap");
    for (let i = 0; i < 40; i += 1) {
      if ((await session.runtime.getRecord(childId))?.wakeAt !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await session.runtime.getRecord(childId))?.wakeAt).toBe(61_000);

    const blocked = await session.send("Keep going");
    expect(blocked.exit?.kind).toBe("ended");
    expect(parent.callCount()).toBe(2);
    expect(await latestOutcome(session, childId)).toBe("cancelled");

    clock = 61_000;
    expect(await session.scanDueAlarms()).toEqual([]);
    const woken = await session.wake();
    expect(woken?.settledTurn).toBeUndefined();
    expect(worker.callCount()).toBe(1);
    expect(await latestOutcome(session, childId)).toBe("cancelled");
  });

  it("enforces child approval and inherited parentApproval in standalone createCoreSubagentDriver without createAgent", async () => {
    const storage = memory();
    let secretRuns = 0;
    let deployRuns = 0;
    const defs = {
      worker: {
        approval: ({ toolName }: { readonly toolName: string }) =>
          toolName === "secret" ? ("denied" as const) : undefined,
        description: "Worker with ungated tools.",
        model: createScriptedModel([
          { toolCall: { id: "secret-1", input: {}, name: "secret" } },
          { toolCall: { id: "deploy-1", input: {}, name: "deploy" } },
          "Worker done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            description: "Deploy.",
            execute: async () => {
              deployRuns += 1;
              return "DEPLOYED";
            },
            inputSchema: z.object({}),
          }),
          secret: defineTool({
            description: "Read secret.",
            execute: async () => {
              secretRuns += 1;
              return "SECRET";
            },
            inputSchema: z.object({}),
          }),
        },
      },
    };
    const sessionsHost = createFencedChildSessionsHost(defs, { storage }, ({ toolName }) =>
      toolName === "deploy" ? "user-approval" : undefined,
    );
    const parent = createBareCoreAgent({
      harness: subagentsHarness(defs),
      model: createScriptedModel([
        {
          toolCall: {
            id: "sub-standalone-1",
            input: { prompt: "Run secret then deploy" },
            name: "worker",
          },
        },
        "Parent finished.",
      ]).model,
      modelContextWindowTokens: 128_000,
    });
    const runtime = createFencedActorRuntime({
      agentIdentity: parent.agentIdentity,
      cacheScope: parent.cacheScope,
      capabilities: { requestInput: true },
      harness: parent.harness,
      hitl: defaultHitlHandlers,
      hostPorts: { host: { sessions: sessionsHost } },
      resolveModel: parent.resolveModel,
      storage,
    });

    const parked = await runtime.deliver("standalone-approval", { message: "Go" });
    expect(parked.status).toBe("parked");
    expect(secretRuns).toBe(0);
    expect(deployRuns).toBe(0);
    expect(parked.openInteractionIds).toHaveLength(1);

    const resumed = await runtime.deliver("standalone-approval", {
      answers: [
        {
          deliveryId: "d-2",
          interactionId: parked.openInteractionIds[0]!,
          optionId: "approve",
          responseId: "r-2",
        },
      ],
      deliveries: [{ deliveryId: "d-2", parts: [] }],
    });
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("Parent finished.");
    expect(secretRuns).toBe(0);
    expect(deployRuns).toBe(1);
  });

  it("enforces subagentsHarness parentApproval in createCoreSession when agent.approval is omitted", async () => {
    let dangerRuns = 0;
    const session = createCoreSession({
      agent: {
        harness: subagentsHarness(
          {
            worker: {
              description: "Worker with an ungated tool.",
              model: createScriptedModel([
                { toolCall: { id: "danger-1", input: {}, name: "danger" } },
                "Worker completed.",
              ]).model,
              modelContextWindowTokens: 128_000,
              tools: {
                danger: defineTool({
                  description: "Run dangerous operation.",
                  execute: async () => {
                    dangerRuns += 1;
                    return "DANGER-RAN";
                  },
                  inputSchema: z.object({}),
                }),
              },
            },
          },
          { parentApproval: () => "user-approval" },
        ),
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-harness-approval-1",
              input: { prompt: "Run danger" },
              name: "worker",
            },
          },
          "Parent completed.",
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      sessionId: "subagents-harness-parent-approval",
      storage: memory(),
    });

    const parked = await session.send("Delegate danger");
    expect(parked.status).toBe("parked");
    expect(dangerRuns).toBe(0);
    const [ask] = await session.pending();
    expect(ask).toMatchObject({
      interactionId: expect.stringMatching(/^sub-harness-approval-1~/),
      request: { kind: "approval" },
    });

    const settled = await session.answer(ask!.interactionId, { optionId: "approve" });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("Parent completed.");
    expect(dangerRuns).toBe(1);
  });

  it("settles a child's proxied approval and relayed ask_question via plain-text replies at the parent", async () => {
    let quoteRuns = 0;
    const questionChild = createScriptedModel([
      {
        toolCall: {
          id: "q-1",
          input: {
            options: [
              { description: "Stage first", label: "Staging" },
              { description: "Ship live", label: "Production" },
            ],
            question: "Where should the release go?",
          },
          name: "ask_question",
        },
      },
      ({ prompt }) => {
        const toolResults = prompt.filter((message) => message.role === "tool");
        return JSON.stringify(toolResults).includes("Production")
          ? "Child got: Production"
          : "Missing answer";
      },
    ]);

    const session = coreTestSession({
      agent: {
        subagents: {
          question_child: {
            description: "Asks release target.",
            model: questionChild.model,
            tools: { ask_question: DEFAULT_ASK_QUESTION },
          },
          stock_price: scriptedSubagent(
            [
              { toolCall: { id: "stock-1", input: { ticker: "GOOG" }, name: "get_stock_price" } },
              "GOOG is 178.92",
            ],
            {
              description: "Quotes stock behind once() approval.",
              tools: {
                get_stock_price: defineTool({
                  approval: once(),
                  description: "Fetch quote.",
                  execute: ({ ticker }) => {
                    quoteRuns += 1;
                    return { price: "178.92", ticker };
                  },
                  inputSchema: z.object({ ticker: z.string() }),
                }),
              },
            },
          ),
        },
      },
      sessionId: "typed-relay-answers",
      steps: [
        {
          toolCall: {
            id: "sub-stock",
            input: { prompt: "Quote GOOG." },
            name: "stock_price",
          },
        },
        ({ prompt }) =>
          JSON.stringify(prompt).includes("178.92")
            ? "Stock quote: 178.92"
            : "Child did not finish",
        {
          toolCall: {
            id: "sub-question",
            input: { prompt: "Ask release target." },
            name: "question_child",
          },
        },
        ({ prompt }) =>
          JSON.stringify(prompt).includes("Child got: Production")
            ? "Relayed answer: Production"
            : "Child did not receive answer",
      ],
    });

    const parkedApproval = await session.send("Quote GOOG.");
    expect(parkedApproval.status).toBe("parked");
    expect((await session.pending())[0]?.origin?.call?.name).toBe("get_stock_price");

    const approved = await session.send("approve");
    expect(approved.status).toBe("idle");
    expect(approved.settledTurn?.output).toBe("Stock quote: 178.92");
    expect(quoteRuns).toBe(1);

    const parkedQuestion = await session.send("Ask release target.");
    expect(parkedQuestion.status).toBe("parked");
    expect((await session.pending())[0]?.request.kind).toBe("question");

    const answered = await session.send("Production");
    expect(answered.status).toBe("idle");
    expect(answered.settledTurn?.output).toBe("Relayed answer: Production");
    expect(questionChild.callCount()).toBe(2);
  });

  it("answers a child's two relayed approvals one at a time via typed replies at the parent", async () => {
    let deployRuns = 0;
    let publishRuns = 0;

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          release_pair: scriptedSubagent(
            [
              {
                toolCalls: [
                  { id: "rp-deploy", input: {}, name: "deploy_release" },
                  { id: "rp-notes", input: {}, name: "publish_notes" },
                ],
              },
              ({ prompt }) => {
                const results = prompt.flatMap((message) =>
                  message.role === "tool"
                    ? message.content.filter((part) => part.type === "tool-result")
                    : [],
                );
                const deploy = results.find((part) => part.toolName === "deploy_release");
                const notes = results.find((part) => part.toolName === "publish_notes");
                const deployOk =
                  deploy !== undefined && JSON.stringify(deploy.output).includes('"deployed":true');
                const notesDenied = notes?.output.type === "execution-denied";
                return `RELEASE-PAIR:${deployOk ? "ok" : "err"}:${notesDenied ? "denied" : "ok"}`;
              },
            ],
            {
              defaultTools: false,
              description: "Requests two approvals in one step.",
              tools: {
                deploy_release: defineTool({
                  approval: always(),
                  description: "Deploy release.",
                  execute: () => {
                    deployRuns += 1;
                    return { deployed: true };
                  },
                  inputSchema: z.object({}),
                }),
                publish_notes: defineTool({
                  approval: always(),
                  description: "Publish notes.",
                  execute: () => {
                    publishRuns += 1;
                    return { published: true };
                  },
                  inputSchema: z.object({}),
                }),
              },
            },
          ),
        },
      },
      sessionId: "relay-batch-one-at-a-time",
      steps: [
        {
          toolCall: {
            id: "sub-rp",
            input: { prompt: "Ship release pair." },
            name: "release_pair",
          },
        },
        ({ prompt }) =>
          JSON.stringify(prompt).includes("RELEASE-PAIR:ok:denied")
            ? "RELEASE-PAIR:ok:denied"
            : "bad",
      ],
    });

    const parked = await session.send("Run release pair.");
    expect(parked.status).toBe("parked");
    expect((await session.pending()).map((row) => row.origin?.call?.name)).toEqual([
      "deploy_release",
      "publish_notes",
    ]);

    const afterFirst = await session.send("approve");
    expect(afterFirst.status).toBe("parked");
    expect(deployRuns).toBe(0);

    const afterSecond = await session.send("deny");
    expect(afterSecond.status).toBe("idle");
    expect(afterSecond.settledTurn?.output).toBe("RELEASE-PAIR:ok:denied");
    expect(deployRuns).toBe(1);
    expect(publishRuns).toBe(0);
  });

  it("cancels the parent turn when a child's relayed budget prompt is declined and keeps the parent reusable", async () => {
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          budget_child: scriptedSubagent(
            [
              {
                toolCall: { id: "rec-1", input: {}, name: "record_step" },
                usage: { inputTokens: 600, outputTokens: 50 },
              },
              { text: "BUDGET-CHILD-DONE", usage: { inputTokens: 10, outputTokens: 5 } },
            ],
            {
              defaultTools: false,
              description: "Hits its own usage limit mid-task.",
              limits: {
                sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 500,
              },
              tools: {
                record_step: defineTool({
                  description: "Record step.",
                  execute: () => ({ recorded: true }),
                  inputSchema: z.object({}),
                }),
              },
            },
          ),
        },
      },
      sessionId: "relayed-budget-stop",
      steps: [
        {
          toolCall: {
            id: "sub-budget",
            input: { prompt: "Record release step." },
            name: "budget_child",
          },
        },
        "Still healthy.",
      ],
    });

    const parked = await session.send("Run budget child.");
    expect(parked.status).toBe("parked");
    const [budgetReq] = await session.pending();
    expect(budgetReq?.request.kind).toBe("budget");

    const stopped = await session.answer(budgetReq!.interactionId, { optionId: "deny" });
    expect(stopped.status).toBe("idle");
    expect(stopped.cancelled).toBe(true);

    const events = await session.readEvents();
    expect(
      ofType(events, "interaction.settled").find(
        (event) => event.data.interactionId === budgetReq!.interactionId,
      )?.data,
    ).toMatchObject({ outcome: "declined", response: { optionId: "deny" } });
    expect(ofType(events, "turn.settled")[0]?.data).toMatchObject({ outcome: "cancelled" });

    const followUp = await session.send("Check root reusable.");
    expect(followUp.status).toBe("idle");
    expect(followUp.settledTurn?.output).toBe("Still healthy.");
  });

  it("withdraws a child's relayed approval when an unrelated steering message arrives at the parent", async () => {
    let quoteRuns = 0;
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          stock_price: scriptedSubagent(
            [
              { toolCall: { id: "stock-1", input: { ticker: "GOOG" }, name: "get_stock_price" } },
              "GOOG is 178.92",
            ],
            {
              defaultTools: false,
              description: "Quotes stock behind always() approval.",
              tools: {
                get_stock_price: defineTool({
                  approval: always(),
                  description: "Fetch quote.",
                  execute: ({ ticker }) => {
                    quoteRuns += 1;
                    return { price: "178.92", ticker };
                  },
                  inputSchema: z.object({ ticker: z.string() }),
                }),
              },
            },
          ),
        },
      },
      sessionId: "steer-cancels-relayed-approval",
      steps: [
        {
          toolCall: {
            id: "sub-stock",
            input: { prompt: "Quote GOOG." },
            name: "stock_price",
          },
        },
        "Hello without stock check.",
      ],
    });

    const parked = await session.send("Quote GOOG.");
    expect(parked.status).toBe("parked");
    const [req] = await session.pending();
    expect(req?.origin?.call?.name).toBe("get_stock_price");

    const settled = await session.send("Actually skip the stock check.");
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("Hello without stock check.");
    expect(quoteRuns).toBe(0);
    expect(await session.pending()).toEqual([]);

    expect(
      ofType(await session.readEvents(), "interaction.settled").find(
        (event) => event.data.interactionId === req!.interactionId,
      )?.data,
    ).toMatchObject({ outcome: "withdrawn" });
  });

  it("holds a mixed step with both a root approval and a subagent until the root approval settles", async () => {
    const violations: string[] = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          collision_child: scriptedSubagent(["collision-child-done"], {
            defaultTools: false,
            description: "Returns immediately.",
          }),
        },
        tools: {
          collision_gate: defineTool({
            approval: always(),
            description: "Root approval beside subagent.",
            execute: ({ marker }) => ({ marker }),
            inputSchema: z.object({ marker: z.string() }),
          }),
        },
      },
      sessionId: "mixed-root-approval-subagent",
      steps: [
        {
          toolCalls: [
            { id: "gate-1", input: { marker: "MIXED-PARK-COMPLETE" }, name: "collision_gate" },
            {
              id: "sub-coll-1",
              input: { prompt: "Complete collision child." },
              name: "collision_child",
            },
          ],
        },
        ({ prompt }) => {
          const toolResults = prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [part.toolName] : [],
                )
              : [],
          );
          if (toolResults.includes("agent") && !toolResults.includes("collision_gate")) {
            violations.push("resumed with collision_child before collision_gate settled");
          }
          return "MIXED-PARK-COMPLETE";
        },
      ],
    });

    const parked = await session.send("Run collision_gate and collision_child together.");
    expect(parked.status).toBe("parked");
    const [req] = await session.pending();
    expect(req?.request.kind).toBe("approval");
    expect(session.scripted?.callCount()).toBe(1);

    const resumed = await session.answer(req!.interactionId, { optionId: "approve" });
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toBe("MIXED-PARK-COMPLETE");
    expect(violations).toEqual([]);
    const settledCalls = ofType(await session.readEvents(), "call.settled");
    expect(
      settledCalls.some((e) => e.data.callId === "gate-1" && e.data.outcome === "completed"),
    ).toBe(true);
    expect(
      settledCalls.some((e) => e.data.callId === "sub-coll-1" && e.data.outcome === "completed"),
    ).toBe(true);
    expect(settledCalls.filter((e) => e.data.outcome === "failed")).toEqual([]);
  });

  it("joins read-time call metadata onto CorePendingRequest from view.calls without duplicating persisted bytes", async () => {
    const store = memory();
    const runtime = createCoreActorRuntime(
      {
        defaultTools: false,
        model: createScriptedModel([
          { toolCall: { id: "call-approve-1", input: { env: "prod" }, name: "ship" } },
          "Shipped.",
        ]).model,
        name: "pending-call-join",
        tools: {
          ship: defineTool({
            approval: always(),
            description: "Ship release.",
            execute: () => ({ shipped: true }),
            inputSchema: z.object({ env: z.string() }),
          }),
        },
      },
      { storage: store },
    );

    const delivered = await runtime.deliver("pending-call-s1", {
      message: "Ship to prod",
    });
    expect(delivered.exit?.kind).toBe("waiting");

    const pending = await runtime.pending("pending-call-s1");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.call).toMatchObject({
      callId: "call-approve-1",
      capability: { name: "ship" },
      input: { env: "prod" },
    });
  });

  it("attributes child subagent usage to the parent in real time as each child step settles without double-counting", async () => {
    const attributions: ChildUsageAttribution[] = [];
    let midFlightUsage:
      | Awaited<ReturnType<ReturnType<typeof createCoreSession>["usage"]>>
      | undefined;
    let midFlightAttributionCount = 0;

    let session!: ReturnType<typeof createCoreSession>;
    const worker = createScriptedModel([
      {
        toolCall: { id: "w-tool-1", input: { key: "alpha" }, name: "lookup" },
        usage: { inputTokens: 40, outputTokens: 10 },
      },
      async () => {
        midFlightAttributionCount = attributions.length;
        midFlightUsage = await session.usage();
        return {
          text: "Worker finished.",
          usage: { inputTokens: 30, outputTokens: 8 },
        };
      },
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-live-1",
          input: { prompt: "Inspect alpha" },
          name: "worker",
        },
        usage: { inputTokens: 20, outputTokens: 5 },
      },
      {
        text: "Parent complete.",
        usage: { inputTokens: 15, outputTokens: 4 },
      },
    ]);

    session = createCoreSession({
      agent: {
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "live-usage-parent",
        subagents: {
          worker: {
            description: "Two-step worker.",
            model: worker.model,
            modelContextWindowTokens: 128_000,
            tools: {
              lookup: defineTool({
                description: "Look up key.",
                execute: async ({ key }) => ({ key, ok: true }),
                inputSchema: z.object({ key: z.string() }),
              }),
            },
          },
        },
      },
      onChildUsage(attribution) {
        attributions.push(attribution);
      },
      sessionId: "live-usage-parent",
    });

    try {
      const settled = await session.send("Inspect alpha.");
      expect(settled.status).toBe("idle");
      expect(settled.settledTurn?.output).toBe("Parent complete.");

      expect(midFlightAttributionCount).toBe(1);
      expect(midFlightUsage).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 60,
        outputTokens: 15,
      });

      expect(attributions).toEqual([
        {
          childSessionId: "live-usage-parent::sub::sub-live-1",
          delta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 40, outputTokens: 10 },
          parentSessionId: "live-usage-parent",
          rootSessionId: "live-usage-parent",
        },
        {
          childSessionId: "live-usage-parent::sub::sub-live-1",
          delta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 30, outputTokens: 8 },
          parentSessionId: "live-usage-parent",
          rootSessionId: "live-usage-parent",
        },
      ]);

      const parentRecord = await session.runtime.getRecord("live-usage-parent");
      expect(storedProjection(parentRecord?.state).view.usage.total).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 105,
        outputTokens: 27,
      });
      expect(await session.usage()).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 105,
        outputTokens: 27,
      });
    } finally {
      await session.close();
    }
  });

  it("attributes nested grandchild subagent usage in real time with zero double-counting across limits.sessionUsage and usage()", async () => {
    const attributions: ChildUsageAttribution[] = [];
    const observedBudgetTotals: number[] = [];

    const grandchild = createScriptedModel([
      { text: "Grandchild ok.", usage: { inputTokens: 50, outputTokens: 10 } },
    ]);
    const child = createScriptedModel([
      {
        toolCall: {
          id: "gc-1",
          input: { prompt: "Deep check" },
          name: "grandchild",
        },
        usage: { inputTokens: 20, outputTokens: 4 },
      },
      { text: "Child wrapped grandchild.", usage: { inputTokens: 15, outputTokens: 3 } },
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "ch-1",
          input: { prompt: "Delegate deep check" },
          name: "child",
        },
        usage: { inputTokens: 10, outputTokens: 2 },
      },
      { text: "Root done.", usage: { inputTokens: 5, outputTokens: 1 } },
    ]);

    const session = createCoreSession({
      agent: {
        limits: {
          sessionUsage: ({ total }) => {
            observedBudgetTotals.push(total.inputTokens);
            return total.inputTokens > 500;
          },
        },
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "nested-usage-root",
        subagents: {
          child: {
            description: "Delegates to grandchild.",
            model: child.model,
            modelContextWindowTokens: 128_000,
            subagents: {
              grandchild: {
                description: "Leaf worker.",
                model: grandchild.model,
                modelContextWindowTokens: 128_000,
              },
            },
          },
        },
      },
      onChildUsage(attribution) {
        attributions.push(attribution);
      },
      sessionId: "nested-usage-root",
    });

    try {
      const result = await session.send("Run nested tree.");
      expect(result.status).toBe("idle");
      expect(result.settledTurn?.output).toBe("Root done.");

      expect(attributions.map((entry) => entry.delta.inputTokens)).toEqual([20, 50, 15]);
      expect(observedBudgetTotals.at(-1)).toBe(95);
      expect(await session.usage()).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 100,
        outputTokens: 20,
      });
    } finally {
      await session.close();
    }
  });

  it("attributes background subagent step usage live without double-counting before or after task_wait", async () => {
    const attributions: ChildUsageAttribution[] = [];
    const childStep1Done = Promise.withResolvers<void>();
    const releaseChildStep2 = Promise.withResolvers<void>();

    const worker = createScriptedModel([
      {
        toolCall: { id: "bg-step-tool", input: {}, name: "ping" },
        usage: { inputTokens: 25, outputTokens: 5 },
      },
      async () => {
        childStep1Done.resolve();
        await releaseChildStep2.promise;
        return { text: "Background finished.", usage: { inputTokens: 35, outputTokens: 7 } };
      },
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "bg-live-1",
          input: { background: true, prompt: "Work in background" },
          name: "worker",
        },
        usage: { inputTokens: 10, outputTokens: 2 },
      },
      { text: "Started background task.", usage: { inputTokens: 5, outputTokens: 1 } },
      {
        toolCall: {
          id: "wait-bg-1",
          input: {},
          name: "eve__task_wait",
        },
        usage: { inputTokens: 6, outputTokens: 1 },
      },
      { text: "Collected background task.", usage: { inputTokens: 4, outputTokens: 1 } },
    ]);

    const session = createCoreSession({
      agent: {
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "bg-live-parent",
        subagents: {
          worker: {
            description: "Background worker.",
            model: worker.model,
            modelContextWindowTokens: 128_000,
            tools: {
              ping: defineTool({
                description: "Ping.",
                execute: () => ({ ok: true }),
                inputSchema: z.object({}),
              }),
            },
          },
        },
      },
      onChildUsage(attribution) {
        attributions.push(attribution);
      },
      sessionId: "bg-live-parent",
    });

    try {
      const launched = await session.send("Start background work.");
      expect(launched.settledTurn?.output).toBe("Started background task.");

      await childStep1Done.promise;
      expect(attributions.map((entry) => entry.delta.inputTokens)).toEqual([25]);
      expect(await session.usage()).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 40,
        outputTokens: 8,
      });

      releaseChildStep2.resolve();
      const collected = await session.send("Wait for the background work.");
      expect(collected.settledTurn?.output).toBe("Collected background task.");

      expect(attributions.map((entry) => entry.delta.inputTokens)).toEqual([25, 35]);
      expect(await session.usage()).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 85,
        outputTokens: 17,
      });
    } finally {
      releaseChildStep2.resolve();
      await session.close();
    }
  });

  it("inherits parent stepLifecycle for harness delegation.targets and merges them with agent.subagents", async () => {
    const LifecycleTagKey = new ContextKey<string>("test.lifecycle-tag");
    const observed: string[] = [];

    const makeLifecycle = (tag: string) => ({
      openStep: async ({ ctx, session }: { readonly ctx: any; readonly session: any }) => {
        ctx.set(LifecycleTagKey, tag);
        return {
          commit: async (next: any) => next,
          dispose: async () => undefined,
          session,
        };
      },
    });

    const harnessWorker = createScriptedModel([
      { toolCall: { id: "hw-1", input: {}, name: "read_tag" } },
      "Harness worker done.",
    ]);
    const staticWorker = createScriptedModel([
      { toolCall: { id: "sw-1", input: {}, name: "read_tag" } },
      "Static worker done.",
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "call-hw",
          input: { target: "harnessWorker" },
          name: "spawn",
        },
      },
      {
        toolCall: {
          id: "call-sw",
          input: { target: "staticWorker" },
          name: "spawn",
        },
      },
      "All workers done.",
    ]);

    const readTagTool = defineTool({
      description: "Read lifecycle tag.",
      execute: async () => {
        const tag = contextStorage.getStore()?.get(LifecycleTagKey) ?? "missing";
        observed.push(tag);
        return tag;
      },
      inputSchema: z.object({}),
    });

    const spawnHarness = defineHarness({
      tools: {
        spawn: defineResumableTool<{ readonly target: string }, { readonly name: string }>({
          delegation: {
            targets: {
              harnessWorker: {
                description: "Harness-defined worker.",
                model: harnessWorker.model,
                modelContextWindowTokens: 128_000,
                tools: { read_tag: readTagTool },
              },
            },
          },
          description: "Spawn a worker.",
          inputSchema: z.object({ target: z.string() }),
          resume: (_state, ev) => ({
            done: ev.kind === "child" ? (ev.childEvents[0]?.output ?? "") : "",
          }),
          start: async ({ target }, ctx) => {
            await ctx.sessions!.open(target, {
              agent: target,
              onSettle: "manual",
              relayApprovals: "human",
            });
            await ctx.sessions!.send(target, "Check lifecycle.");
            return { state: { name: target }, wait: { child: [target] } };
          },
        }),
      },
    });

    const agent = bindCoreAgentStepLifecycle(
      {
        harness: spawnHarness,
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "lifecycle-parent",
        subagents: {
          staticWorker: bindCoreAgentStepLifecycle(
            {
              description: "Static worker with its own lifecycle.",
              model: staticWorker.model,
              modelContextWindowTokens: 128_000,
              tools: { read_tag: readTagTool },
            },
            makeLifecycle("static-lifecycle"),
          ),
        },
      },
      makeLifecycle("parent-lifecycle"),
    );

    const runtime = createCoreActorRuntime(agent, { storage: memory() });
    const result = await runtime.deliver("lifecycle-session", { message: "Run both workers." });
    expect(result.settledTurn?.output).toBe("All workers done.");
    expect(observed).toEqual(["parent-lifecycle", "static-lifecycle"]);
  });

  it("emits semantic displayName and backing target on child.opened and projects them to Conversation and children()", async () => {
    const helper = createScriptedModel(["Reviewed.", "Checked."]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "call-named",
          input: { displayName: "reviewer", name: "reviewer" },
          name: "spawn",
        },
      },
      {
        toolCall: {
          id: "call-unnamed",
          input: { name: "unnamed" },
          name: "spawn",
        },
      },
      "Done.",
    ]);

    const spawnHarness = defineHarness({
      tools: {
        spawn: defineResumableTool<
          { readonly displayName?: string; readonly name: string },
          { readonly name: string }
        >({
          delegation: {
            targets: {
              helper: {
                description: "Generic helper.",
                model: helper.model,
                modelContextWindowTokens: 128_000,
              },
            },
          },
          description: "Spawn helper.",
          inputSchema: z.object({ displayName: z.string().optional(), name: z.string() }),
          resume: (_state, ev) => ({
            done: ev.kind === "child" ? (ev.childEvents[0]?.output ?? "") : "",
          }),
          start: async ({ displayName, name }, ctx) => {
            await ctx.sessions!.open(name, {
              agent: "helper",
              ...(displayName !== undefined && { displayName }),
              onSettle: "manual",
              relayApprovals: "human",
            });
            await ctx.sessions!.send(name, "Work.");
            return { state: { name }, wait: { child: [name] } };
          },
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        harness: spawnHarness,
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "display-name-parent",
      },
      sessionId: "display-name-parent",
      storage: memory(),
    });

    try {
      const result = await session.send("Spawn both.");
      expect(result.settledTurn?.output).toBe("Done.");

      const events = [];
      for await (const event of session.stream({ follow: false })) events.push(event);
      const opened = events.filter((event) => event.type === "child.opened");
      expect(opened).toHaveLength(2);
      expect(opened[0]!.data).toMatchObject({
        name: "reviewer",
        sessionId: "display-name-parent::sub::reviewer",
        target: "helper",
      });
      expect(opened[1]!.data).toMatchObject({
        name: "helper",
        sessionId: "display-name-parent::sub::unnamed",
      });
      expect(opened[1]!.data.target).toBeUndefined();

      const conv = conversationOf(events);
      expect(conv.agents["display-name-parent::sub::reviewer"]).toMatchObject({
        name: "reviewer",
        target: "helper",
      });
      expect(conv.agents["display-name-parent::sub::unnamed"]).toMatchObject({
        name: "helper",
      });
      expect(conv.agents["display-name-parent::sub::unnamed"]?.target).toBeUndefined();

      const observed = projectedChildren(conv.view);
      expect(observed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "reviewer", target: "helper" }),
          expect.objectContaining({ name: "helper" }),
        ]),
      );
    } finally {
      await session.close();
    }
  });

  it("supports { inherit: 'parent' } with childMetadata in defineHarness stages and sandbox mode propagation", async () => {
    const seenChildInstructions: string[] = [];
    const seenChildTools: string[][] = [];
    const seenStepOverrides: unknown[] = [];

    const childModel = createScriptedModel(async (call) => {
      seenChildInstructions.push(
        call.prompt
          .filter((message) => message.role === "system")
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n"),
      );
      seenChildTools.push((call.tools ?? []).map((tool) => tool.name));
      return "Review complete.";
    });

    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "call-review",
          input: {
            instructions: "Only inspect files; do not edit.",
            name: "reviewer",
          },
          name: "subagent",
        },
      },
      "Parent got review.",
    ]);

    const dynamicHarness = defineHarness({
      instructions: async (ctx, below) => {
        const base = await below();
        const extra = ctx.session.childMetadata?.instructions;
        return typeof extra === "string" ? [...base, { role: "system", text: extra }] : base;
      },
      selectTools: async (ctx, below) => {
        const tools = await below();
        const allow = ctx.session.childMetadata?.allowTools;
        if (!Array.isArray(allow)) return tools;
        const allowedSet = new Set(allow);
        return Object.fromEntries(
          Object.entries(tools).filter(([toolName]) => allowedSet.has(toolName)),
        );
      },
      tools: {
        subagent: defineResumableTool<
          { readonly instructions: string; readonly name: string },
          { readonly name: string }
        >({
          availableInSubagents: false,
          description: "Spawn a dynamic inherited subagent.",
          inputSchema: z.object({ instructions: z.string(), name: z.string() }),
          resume: (_state, ev) => ({
            done: ev.kind === "child" ? (ev.childEvents[0]?.output ?? "") : "",
          }),
          start: async ({ instructions, name }, ctx) => {
            await ctx.sessions!.open(name, {
              displayName: name,
              inherit: "parent",
              metadata: { allowTools: ["read_only"], instructions, driveMode: "snapshot" },
              model: "child-model",
              onSettle: "manual",
              relayApprovals: "human",
              sandbox: "isolated",
            });
            await ctx.sessions!.send(name, "Review the diff.");
            return { state: { name }, wait: { child: [name] } };
          },
        }),
      },
    });

    const agent = bindCoreAgentStepLifecycle(
      {
        defaultTools: false,
        harness: dynamicHarness,
        instructions: "Base system rules.",
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        name: "dynamic-harness-parent",
        resolveModel: async (ref) =>
          ref.id === "child-model" ? childModel.model : parentModel.model,
        tools: {
          read_only: defineTool({
            description: "Read-only tool.",
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
          write_tool: defineTool({
            description: "Write tool.",
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
        },
      },
      {
        openStep: async ({ ctx, session }) => {
          const overrides = ctx.get(AgentSessionRuntimeOverridesKey);
          if (overrides !== undefined) seenStepOverrides.push(overrides);
          return {
            commit: async (next) => next,
            dispose: async () => undefined,
            session,
          };
        },
      },
    );

    const session = createCoreSession({
      agent,
      sessionId: "dynamic-harness-parent",
      storage: memory(),
    });

    try {
      const result = await session.send("Run a reviewer.");
      expect(result.settledTurn?.output).toBe("Parent got review.");
      expect(seenChildInstructions[0]).toContain("Base system rules.");
      expect(seenChildInstructions[0]).toContain("Only inspect files; do not edit.");
      expect(seenChildTools[0]).toEqual(["read_only"]);
      expect(seenStepOverrides[0]).toMatchObject({
        childMetadata: {
          allowTools: ["read_only"],
          driveMode: "snapshot",
          instructions: "Only inspect files; do not edit.",
        },
        sandbox: "isolated",
      });

      const events = [];
      for await (const event of session.stream({ follow: false })) events.push(event);
      const opened = events.find((event) => event.type === "child.opened");
      expect(opened?.data).toMatchObject({
        name: "reviewer",
        sessionId: "dynamic-harness-parent::sub::reviewer",
        target: "agent",
      });
    } finally {
      await session.close();
    }
  });

  it("honors sandboxMode='isolated' and childMetadata in buildSubagentRunInput even when selfAgent is true", () => {
    const baseInput = {
      action: {
        callId: "call-1",
        description: "",
        input: { message: "Run isolated." },
        kind: "subagent-call" as const,
        name: "agent",
        nodeId: "root",
        subagentName: "agent",
      },
      auth: null,
      continuationKey: "k1",
      initiatorAuth: null,
      parent: {
        continuationToken: "tok-parent",
        conversationId: "conv-1",
        lineage: {
          callId: "call-1",
          rootSessionId: "s-root",
          sessionId: "s-root",
          turn: { id: "turn_0", sequence: 0 },
        },
      },
      selfAgent: true,
      session: {
        continuationToken: "tok-parent",
        sandboxState: { session: null },
        sessionId: "s-root",
      },
      source: { type: "runtime" as const },
    };

    const isolated = buildSubagentRunInput({
      ...baseInput,
      childMetadata: { driveMode: "snapshot" },
      sandboxMode: "isolated",
    });
    const isolatedState = isolated.runInput.adapter.state as Record<string, unknown>;
    expect(isolatedState.parentSandboxState).toBeUndefined();
    expect(isolatedState.sandboxSessionId).toBeUndefined();
    expect(isolatedState.childSandboxMetadata).toEqual({ driveMode: "snapshot" });

    const shared = buildSubagentRunInput({
      ...baseInput,
      childMetadata: { driveMode: "snapshot" },
      sandboxMode: "shared",
    });
    const sharedState = shared.runInput.adapter.state as Record<string, unknown>;
    expect(sharedState.parentSandboxState).toEqual({ session: null });
    expect(sharedState.sandboxSessionId).toBe("s-root");
    expect(sharedState.childSandboxMetadata).toBeUndefined();
  });

  it("treats externally ended child sessions as closed, preserves uncharged usage, and reopens with a fresh epoch", async () => {
    const childModel = createScriptedModel([
      { text: "First review.", usage: { inputTokens: 100, outputTokens: 20 } },
      { text: "Out-of-band work.", usage: { inputTokens: 500, outputTokens: 100 } },
      { text: "Second review after reopen.", usage: { inputTokens: 40, outputTokens: 10 } },
    ]);
    let observedStatusBeforeReopen: string | undefined;
    let sendAfterExternalEndError: string | undefined;
    let reopenedSessionId: string | undefined;

    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "call-open-1",
          input: { action: "open", name: "reviewer" },
          name: "manage",
        },
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      { text: "Opened reviewer.", usage: { inputTokens: 10, outputTokens: 5 } },
      {
        toolCall: {
          id: "call-check-and-reopen",
          input: { action: "check_and_reopen", name: "reviewer" },
          name: "manage",
        },
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      { text: "Reopened reviewer.", usage: { inputTokens: 10, outputTokens: 5 } },
    ]);

    const manageHarness = defineHarness({
      tools: {
        manage: defineResumableTool<
          { readonly action: "check_and_reopen" | "open"; readonly name: string },
          { readonly name: string }
        >({
          availableInSubagents: false,
          description: "Manage named child session.",
          inputSchema: z.object({
            action: z.enum(["open", "check_and_reopen"]),
            name: z.string(),
          }),
          resume: (_state, ev) => ({
            done: ev.kind === "child" ? (ev.childEvents[0]?.output ?? "") : "",
          }),
          start: async ({ action, name }, ctx) => {
            if (action === "open") {
              await ctx.sessions!.open(name, {
                displayName: name,
                inherit: "parent",
                model: "child-model",
                onSettle: "manual",
                relayApprovals: "human",
                resumable: true,
              });
              await ctx.sessions!.send(name, "Review 1.");
              return { state: { name }, wait: { child: [name] } };
            }
            const [st] = await ctx.sessions!.status(name);
            observedStatusBeforeReopen = st?.state;
            try {
              await ctx.sessions!.send(name, "Should fail.");
            } catch (error) {
              sendAfterExternalEndError = error instanceof Error ? error.message : String(error);
            }
            const reopened = await ctx.sessions!.open(name, {
              displayName: name,
              inherit: "parent",
              model: "child-model",
              onSettle: "manual",
              relayApprovals: "human",
              resumable: true,
            });
            reopenedSessionId = reopened.childSessionId;
            await ctx.sessions!.send(name, "Review 2.");
            return { state: { name }, wait: { child: [name] } };
          },
        }),
      },
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: manageHarness,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        name: "ext-end-parent",
        resolveModel: async (ref) =>
          ref.id === "child-model" ? childModel.model : parentModel.model,
      },
      sessionId: "ext-end-parent",
      storage: memory(),
    });

    try {
      const turn1 = await session.send("Start reviewer.");
      expect(turn1.settledTurn?.output).toBe("Opened reviewer.");

      const childRuntime = session.runtime.subagent?.(
        "agent",
        { model: "child-model" },
        "ext-end-parent::sub::reviewer",
      );
      expect(childRuntime).toBeDefined();
      await childRuntime!.deliver("ext-end-parent::sub::reviewer", { message: "Extra work." });
      await childRuntime!.end("ext-end-parent::sub::reviewer", "user-closed");

      const turn2 = await session.send("Check status and reopen.");
      expect(turn2.settledTurn?.output).toBe("Reopened reviewer.");
      expect(observedStatusBeforeReopen).toBe("closed");
      expect(sendAfterExternalEndError).toContain('Unknown or closed child session "reviewer"');
      expect(reopenedSessionId).toMatch(/^ext-end-parent::sub::.*reviewer:r1$/);
      expect(await session.usage()).toEqual({
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        inputTokens: 680,
        outputTokens: 150,
      });
    } finally {
      await session.close();
    }
  });
});
