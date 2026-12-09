import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createCoreSubagentDriver } from "#execution/core-actors/core-subagents.js";
import { defineBuiltinDurableTool } from "#execution/core-actors/durable-tools.js";
import type { SessionStorage } from "#execution/core-actors/storage.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createDurableSleepTool } from "#internal/testing/durable-sleep-tool.js";
import { createScriptedModel } from "#internal/testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

describe("durable core subagents", () => {
  it("delegates to a named subagent in an isolated persisted session on the same storage", async () => {
    const storage = memory();
    const researcher = createScriptedModel([
      { toolCall: { id: "lookup-1", input: { key: "alpha" }, name: "lookup" } },
      "Found alpha=42.",
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-1",
          input: { prompt: "Look up alpha", target: "researcher" },
          name: "agent",
        },
      },
      "Parent final: alpha is 42.",
    ]);

    const session = createCoreSession({
      agent: {
        instructions: "Coordinate subagents.",
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "coordinator",
        subagents: {
          researcher: {
            description: "Looks up facts.",
            instructions: "Use lookup and summarize.",
            model: researcher.model,
            modelContextWindowTokens: 128_000,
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
      storage,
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
    const storage = memory();
    const observedLimits: number[] = [];
    const worker = createScriptedModel([
      { text: "Worker analysis done.", usage: { inputTokens: 80, outputTokens: 20 } },
    ]);
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-usage-1",
          input: { prompt: "Analyze", target: "worker" },
          name: "agent",
        },
        usage: { inputTokens: 30, outputTokens: 10 },
      },
      { text: "Should not run after budget exceeded", usage: { inputTokens: 10, outputTokens: 5 } },
    ]);

    const session = createCoreSession({
      agent: {
        limits: {
          sessionUsage: ({ total }) => {
            observedLimits.push(total.inputTokens);
            return total.inputTokens > 100;
          },
        },
        model: parent.model,
        modelContextWindowTokens: 128_000,
        name: "budgeted-parent",
        subagents: {
          worker: {
            description: "Heavy worker.",
            model: worker.model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      capabilities: { requestInput: false },
      sessionId: "budget-parent-1",
      storage,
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
                input: { prompt: "Wait for j-7", target: "worker" },
                name: "agent",
              },
            },
      );
      return {
        agent: {
          model: parent.model,
          modelContextWindowTokens: 128_000,
          name: "parent-restart",
          subagents: {
            worker: {
              description: "Durable job poller.",
              model: worker.model,
              modelContextWindowTokens: 128_000,
              tools: {
                poll_job: defineBuiltinDurableTool({
                  description: "Fetch once, then sleep before completing.",
                  inputSchema: z.object({ job: z.string() }),
                  run: async ({ job }: { readonly job: string }, ctx) => {
                    const ticket = await ctx.step("fetch", () => {
                      fetchRuns += 1;
                      return { id: `${job}-ticket-${fetchRuns}` };
                    });
                    await ctx.sleep(10_000);
                    return { done: true, ticket };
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

    const first = createCoreSession({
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
    const restarted = createCoreSession({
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
    const sleeper = createCoreSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-cancel-1",
              input: { prompt: "Sleep", target: "sleeper" },
              name: "agent",
            },
          },
          "Should not finish",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          sleeper: {
            description: "Sleeps durably.",
            model: createScriptedModel([
              { toolCall: { id: "nap-1", input: {}, name: "nap" } },
              "Woke up",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: {
              nap: defineBuiltinDurableTool({
                description: "Nap.",
                inputSchema: z.object({}),
                run: async (_input, ctx) => {
                  await ctx.sleep(10_000);
                  return "rested";
                },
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
    const active = createCoreSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-cancel-2",
              input: { prompt: "Work", target: "blocker" },
              name: "agent",
            },
          },
          "Never",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          blocker: {
            description: "Blocks in tool.",
            model: createScriptedModel([
              { toolCall: { id: "hold-1", input: {}, name: "hold" } },
              "Done",
            ]).model,
            modelContextWindowTokens: 128_000,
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
    const storage = memory();
    const parent = createScriptedModel([
      {
        toolCalls: [
          { id: "par-a", input: { prompt: "Task A", target: "alpha" }, name: "agent" },
          { id: "par-b", input: { prompt: "Task B", target: "beta" }, name: "agent" },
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
          input: { prompt: "Deep task", target: "grandchild" },
          name: "agent",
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

    const session = createCoreSession({
      agent: {
        model: parent.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          alpha: {
            description: "Sleeps 3s.",
            model: alpha.model,
            modelContextWindowTokens: 128_000,
            tools: {
              nap: defineBuiltinDurableTool({
                description: "Sleep 3s.",
                inputSchema: z.object({}),
                run: async (_input, ctx) => {
                  await ctx.sleep(3_000);
                  return "a-ok";
                },
              }),
            },
          },
          beta: {
            description: "Delegates to grandchild.",
            model: beta.model,
            modelContextWindowTokens: 128_000,
            subagents: {
              grandchild: {
                description: "Sleeps 7s.",
                model: grandchild.model,
                modelContextWindowTokens: 128_000,
                tools: {
                  gnap: defineBuiltinDurableTool({
                    description: "Sleep 7s.",
                    inputSchema: z.object({}),
                    run: async (_input, ctx) => {
                      await ctx.sleep(7_000);
                      return "g-ok";
                    },
                  }),
                },
              },
            },
          },
        },
      },
      now: () => clock,
      sessionId: "tree-parent",
      storage,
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
      createCoreSession({
        agent: {
          model: createScriptedModel((opts) =>
            JSON.stringify(opts.prompt).includes("Child finished once")
              ? "Recovered parent answer."
              : {
                  toolCall: {
                    id: "sub-crash-1",
                    input: { prompt: "Run once", target: "worker" },
                    name: "agent",
                  },
                },
          ).model,
          modelContextWindowTokens: 128_000,
          subagents: {
            worker: {
              description: "Runs once.",
              model: childModel.model,
              modelContextWindowTokens: 128_000,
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
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-obs-1",
              input: { prompt: "Say secret", target: "worker" },
              name: "agent",
            },
          },
          "PARENT-DONE",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel(["CHILD-ONLY-TEXT"]).model,
            modelContextWindowTokens: 128_000,
          },
        },
      },
      onEvent: (publication) => {
        publications.push(publication);
      },
      sessionId: "obs-parent",
      storage: memory(),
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

  it("fails closed when a child subagent hits an approval-gated tool instead of deadlocking the parent", async () => {
    const parent = createScriptedModel([
      {
        toolCall: {
          id: "sub-approval-1",
          input: { prompt: "Run dangerous tool", target: "worker" },
          name: "agent",
        },
      },
      "Parent recovered from denied child tool.",
    ]);
    const session = createCoreSession({
      agent: {
        model: parent.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            description: "Worker with gated tool.",
            model: createScriptedModel([
              { toolCall: { id: "danger-1", input: {}, name: "danger" } },
              "Tool was denied.",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: {
              danger: defineTool({
                approval: () => "user-approval",
                description: "Dangerous.",
                execute: async () => "ran",
                inputSchema: z.object({}),
              }),
            },
          },
        },
      },
      sessionId: "approval-child-parent",
      storage: memory(),
    });

    const result = await session.send("Try dangerous work");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toBe("Parent recovered from denied child tool.");
  });

  it("throws when starting a core subagent without a parent sessionId", () => {
    const driver = createCoreSubagentDriver(
      {
        worker: {
          description: "Worker.",
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        },
      },
      { storage: memory() },
    );

    expect(() =>
      driver.start!({
        callId: "call-no-parent",
        definition: undefined,
        event: { sequence: 1, stepIndex: 0, turnId: "turn_0" },
        input: { prompt: "hi", target: "worker" },
        toolName: "agent",
      }),
    ).toThrow("without a parent sessionId");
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
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-root-only",
              input: { prompt: "Try calling root_direct", target: "worker" },
              name: "agent",
            },
          },
          "Parent done.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel((opts) => {
              childCalls.push(JSON.stringify(opts.tools ?? []));
              return opts.prompt.some((m) => m.role === "tool")
                ? "Child finished."
                : { toolCall: { id: "c-root-1", input: {}, name: "root_direct" } };
            }).model,
            modelContextWindowTokens: 128_000,
            tools: rootOnlyTools,
          },
        },
        tools: rootOnlyTools,
      },
      sessionId: "root-only-parent",
      storage: memory(),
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
    const session = createCoreSession({
      agent: {
        limits: { sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100 },
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-cancel-usage",
              input: { prompt: "Work and sleep", target: "worker" },
              name: "agent",
            },
          },
          "Should not run after budget exceeded",
        ]).model,
        modelContextWindowTokens: 128_000,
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
            modelContextWindowTokens: 128_000,
            tools: { sleep: sleep.tool },
          },
        },
      },
      capabilities: { requestInput: false },
      now: () => clock,
      sessionId: "cancel-usage-parent",
      storage: memory(),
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
    const session = createCoreSession({
      agent: {
        model: createScriptedModel([
          {
            toolCall: {
              id: "sub-wake-guard",
              input: { prompt: "Sleep", target: "worker" },
              name: "agent",
            },
          },
          "Done",
        ]).model,
        modelContextWindowTokens: 128_000,
        name: "root-agent",
        subagents: {
          worker: {
            description: "Worker.",
            model: createScriptedModel([
              { toolCall: { id: "nap-2", input: { ms: 5_000 }, name: "sleep" } },
              "Woke",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: { sleep: sleep.tool },
          },
        },
      },
      now: () => clock,
      sessionId: "wake-guard-parent",
      storage: memory(),
    });

    await session.send("Nap");
    clock = 7_000;
    await expect(session.runtime.wake("wake-guard-parent::sub::sub-wake-guard")).rejects.toThrow(
      "Cannot wake subagent session",
    );
  });
});
