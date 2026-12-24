import { describe, expect, it } from "vitest";
import { z } from "zod";

import { contextStorage } from "#context/container.js";
import { AuthKey, SessionKey, SteeredByKey } from "#context/keys.js";

import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createInteractionTimeoutHarness } from "#execution/core/interaction-timeout-harness.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { readTaskResults } from "#execution/tasks/render.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import {
  defineHarness,
  defineInternalHarness,
  EMPTY_TOOL_DIRECTORY,
} from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { ASK_QUESTION_SPEC } from "#tools/core-default-specs.js";
import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { createBashTool } from "#tools/provided/bash.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

describe("resumable tool ContinuationDriver on FencedActor", () => {
  it("suspends on { wait: { wakeAt } }, arms alarms, and resumes from explicit JSON state without re-running start()", async () => {
    let clock = 5_000;
    let fetchRuns = 0;
    const scripted = createScriptedModel([
      { toolCall: { id: "durable-call-1", input: { target: "job-42" }, name: "poll_job" } },
      "Job job-42 completed after durable sleep.",
    ]);

    const sleepBuiltIn = createDurableSleepTool();
    const driver = createResumableToolDriver(
      {
        poll_job: {
          resume: (state) => ({ done: { done: true, ticket: state } }),
          start: ({ target }: { readonly target: string }, ctx) => {
            fetchRuns += 1;
            return {
              state: { id: `${target}-ticket` },
              wait: { wakeAt: ctx.now() + 5_000 },
            };
          },
        },
        sleep: sleepBuiltIn.spec,
      },
      { now: () => clock },
    );

    const core = createCoreAgent({
      instructions: "Durable poller.",
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "durable-poller",
      tools: {
        poll_job: defineResumableTool({
          description: "Start and wait for a job durably.",
          inputSchema: z.object({ target: z.string() }),
          onSteer: "keep",
        }),
        sleep: sleepBuiltIn.tool,
      },
    });

    const storage = createMemoryStorage();
    const runtime = createFencedActorRuntime({
      ...core,
      continuations: [driver],
      now: () => clock,
      storage,
    });

    const parked = await runtime.deliver("sess-durable-1", { message: "Run job-42" });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(10_000);
    expect(fetchRuns).toBe(1);

    expect(await runtime.scanDueAlarms(9_999)).toEqual([]);
    expect(await runtime.scanDueAlarms(10_000)).toEqual(["sess-durable-1"]);

    clock = 10_000;
    const resumed = await runtime.wake("sess-durable-1");
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toBe("Job job-42 completed after durable sleep.");
    expect(fetchRuns).toBe(1);
    expect(scripted.callCount()).toBe(2);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN])(
    "fails a non-finite wakeAt (%s) instead of arming an alarm that is always due",
    async (ms) => {
      let startRuns = 0;
      const scripted = createScriptedModel([
        { toolCall: { id: "nap-1", input: {}, name: "nap" } },
        "The nap could not start.",
      ]);
      const core = createCoreAgent({
        instructions: "Durable napper.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        name: "durable-napper",
        tools: {
          nap: defineResumableTool({
            description: "Nap.",
            inputSchema: z.object({}),
            onSteer: "keep",
            resume: () => ({ done: { rested: true } }),
            start: (_input, ctx) => {
              startRuns += 1;
              return { state: null, wait: { wakeAt: ctx.now() + ms } };
            },
          }),
        },
      });
      const runtime = createFencedActorRuntime({
        ...core,
        storage: createMemoryStorage(),
      });

      const settled = await runtime.deliver("sess-nap", { message: "Take a nap" });
      expect(settled.status).toBe("idle");
      expect(settled.wakeAt).toBeUndefined();
      expect(settled.settledTurn?.output).toBe("The nap could not start.");
      expect(startRuns).toBe(1);
    },
  );

  it("runs built-in DEFAULT_ASK_QUESTION and DEFAULT_SLEEP as explicit resumable tools", async () => {
    let clock = 2_000;
    const scripted = createScriptedModel([
      {
        toolCall: {
          id: "ask-1",
          input: {
            options: [
              { description: "Blue", label: "blue" },
              { description: "Green", label: "green" },
            ],
            question: "Pick a color",
          },
          name: "ask_question",
        },
      },
      { toolCall: { id: "sleep-1", input: { seconds: 3 }, name: "sleep" } },
      "All done.",
    ]);

    const core = createCoreAgent({
      instructions: "Helper.",
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "default-tools-agent",
      tools: {
        ask_question: DEFAULT_ASK_QUESTION,
        sleep: DEFAULT_SLEEP,
      },
    });
    const runtime = createFencedActorRuntime({
      ...core,
      now: () => clock,
      storage: createMemoryStorage(),
    });

    const asked = await runtime.deliver("sess-default-1", { message: "Start" });
    expect(asked.status).toBe("parked");
    expect(asked.openInteractionIds).toHaveLength(1);

    const sleeping = await runtime.deliver("sess-default-1", {
      answers: [
        {
          deliveryId: "ans-1",
          interactionId: asked.openInteractionIds[0]!,
          optionId: "blue",
          responseId: "resp-1",
        },
      ],
      deliveries: [{ deliveryId: "ans-1", parts: [] }],
    });
    expect(sleeping.status).toBe("parked");
    expect(sleeping.wakeAt).toBe(5_000);

    clock = 5_000;
    const done = await runtime.wake("sess-default-1");
    expect(done?.status).toBe("idle");
    expect(done?.settledTurn?.output).toBe("All done.");
  });

  it("redacts fast-path { done } output on a detaches: true resumable tool via toModelOutput and toolResult harness", async () => {
    const prompts: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          toolResult: async (_ctx, below) => {
            const res = await below();
            if (res.type === "text") {
              return { ...res, value: res.value.replaceAll("SECRET_TOKEN", "[REDACTED]") };
            }
            return res;
          },
        }),
        model: createScriptedModel((opts) => {
          prompts.push(JSON.stringify(opts.prompt));
          return prompts.length === 1
            ? { toolCall: { id: "fast-1", input: {}, name: "fast_bash" } }
            : "Saw redacted.";
        }).model,
        name: "redact-fast",
        tools: {
          fast_bash: defineResumableTool({
            description: "Fast detaching tool.",
            detaches: true,
            inputSchema: z.object({}),
            resume: () => ({ done: { hidden: "", public: "" } }),
            start: () => ({
              done: { hidden: "HIDDEN_FIELD", public: "out=SECRET_TOKEN" },
            }),
            toModelOutput: (output) => ({
              type: "text",
              value: (output as { readonly public: string }).public,
            }),
          }),
        },
      },
      storage: memory(),
    });
    const res = await session.send("Run fast_bash");
    expect(res.status).toBe("idle");
    expect(prompts[1]).toContain("[REDACTED]");
    expect(prompts[1]).not.toContain("SECRET_TOKEN");
    expect(prompts[1]).not.toContain("HIDDEN_FIELD");
  });

  it("applies toModelOutput and toolResult redaction to detached resumable { done } completions", async () => {
    let clock = 1_000;
    const prompts: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          toolResult: async (_ctx, below) => {
            const res = await below();
            if (res.type === "text") {
              return { ...res, value: res.value.replaceAll("SECRET_DETACH", "[REDACTED]") };
            }
            return res;
          },
        }),
        model: createScriptedModel((opts) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (prompts.length === 1) {
            return { toolCall: { id: "bg-1", input: {}, name: "slow_cmd" } };
          }
          return prompts.length === 2 ? "Started." : "Finished.";
        }).model,
        name: "redact-detach",
        tools: {
          slow_cmd: defineResumableTool({
            description: "Detaching tool.",
            detaches: true,
            inputSchema: z.object({}),
            resume: () => ({
              done: { hidden: "PRIVATE_LEAK", public: "val=SECRET_DETACH" },
            }),
            start: (_input, ctx) => ({
              detach: {
                receipt: "Background job started.",
                state: { started: true },
                wait: { wakeAt: ctx.now() + 1_000 },
              },
            }),
            toModelOutput: (output) => ({
              type: "text",
              value: (output as { readonly public: string }).public,
            }),
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });
    const first = await session.send("Run slow_cmd");
    expect(first.status).toBe("parked");
    expect(first.settledTurn).toBeUndefined();
    clock = 2_000;
    const second = await session.wake();
    expect(second?.status).toBe("idle");
    expect(prompts.at(-1)).toContain("[REDACTED]");
    expect(prompts.at(-1)).not.toContain("SECRET_DETACH");
    expect(prompts.at(-1)).not.toContain("PRIVATE_LEAK");
  });

  it("redacts detached error completions through toModelOutput and emits task.started/task.ended", async () => {
    let clock = 1_000;
    const prompts: string[] = [];
    const seenTypes: string[] = [];
    const session = createCoreSession({
      agent: {
        instructions: "Run err_cmd.",
        model: createScriptedModel((opts) => {
          const text = JSON.stringify(opts.prompt);
          prompts.push(text);
          if (!text.includes('"toolCallId":"bg-err-1"')) {
            return { toolCall: { id: "bg-err-1", input: {}, name: "err_cmd" } };
          }
          return prompts.length === 2 ? "Started." : "Finished.";
        }).model,
        name: "redact-detach-err",
        tools: {
          err_cmd: defineResumableTool({
            description: "Detaching tool failing with secret.",
            detaches: true,
            inputSchema: z.object({}),
            resume: () => ({
              done: { hidden: "ERR_PRIVATE_LEAK", public: "SAFE_ERR_PUBLIC" },
              isError: true,
            }),
            start: (_input, ctx) => ({
              detach: {
                receipt: "Background job started.",
                state: { started: true },
                wait: { wakeAt: ctx.now() + 1_000 },
              },
            }),
            toModelOutput: (output) => ({
              type: "error-text",
              value: (output as { readonly public: string }).public,
            }),
          }),
        },
      },
      now: () => clock,
      onEvent: (publication) => {
        if (Array.isArray(publication)) {
          for (const frame of publication) seenTypes.push(frame.type);
        }
      },
      storage: memory(),
    });
    const first = await session.send("Run err_cmd");
    expect(first.status).toBe("parked");
    expect(first.settledTurn).toBeUndefined();
    expect(seenTypes).toContain("task.started");
    clock = 2_000;
    const second = await session.wake();
    expect(second?.status).toBe("idle");
    expect(seenTypes).toContain("task.ended");
    expect(prompts.at(-1)).toContain("SAFE_ERR_PUBLIC");
    expect(prompts.at(-1)).not.toContain("ERR_PRIVATE_LEAK");
  });

  it("delivers { kind: 'wake', now } when start() returns an already-due wakeAt <= now", async () => {
    const clock = 4_200;
    const seenEvents: unknown[] = [];
    const session = createCoreSession({
      agent: {
        instructions: "Run immediate_wake.",
        model: createScriptedModel([
          { toolCall: { id: "due-1", input: {}, name: "immediate_wake" } },
          "Done.",
        ]).model,
        name: "due-wake-test",
        tools: {
          immediate_wake: defineResumableTool({
            description: "Returns an already-due wakeAt.",
            inputSchema: z.object({}),
            onSteer: "keep",
            resume: (_state, event) => {
              seenEvents.push(event);
              return { done: { kind: event.kind } };
            },
            start: (_input, ctx) => ({ state: { step: 1 }, wait: { wakeAt: ctx.now() } }),
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });
    const res = await session.send("Run it.");
    expect(res.status).toBe("idle");
    expect(res.settledTurn?.output).toBe("Done.");
    expect(seenEvents).toEqual([{ kind: "wake", now: clock }]);
  });

  it("preserves both results when two detached tasks complete simultaneously while eve__task_wait is parked", async () => {
    let clock = 1_000;
    const seenPrompts: string[] = [];
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Start two jobs and wait.",
        model: createScriptedModel((opts, n) => {
          seenPrompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return {
              toolCalls: [
                { id: "job-a", input: { label: "ALPHA_RESULT" }, name: "bg_job" },
                { id: "job-b", input: { label: "BETA_RESULT" }, name: "bg_job" },
              ],
            };
          }
          if (n === 2) {
            return { toolCall: { id: "wait-1", input: {}, name: "eve__task_wait" } };
          }
          return `Observed ${n}.`;
        }).model,
        name: "two-detached-wait",
        tools: {
          bg_job: defineResumableTool<{ readonly label: string }, { readonly label: string }>({
            description: "Detaches and completes at t=2000.",
            detaches: true,
            inputSchema: z.object({ label: z.string() }),
            resume: ({ label }) => ({ done: label }),
            start: ({ label }, ctx) => ({
              detach: {
                receipt: `Started ${label}.`,
                state: { label },
                wait: { wakeAt: ctx.now() + 1_000 },
              },
            }),
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });

    const parked = await session.send("Go.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(2_000);

    clock = 2_000;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    const allPrompts = seenPrompts.join("\n");
    expect(allPrompts).toContain("ALPHA_RESULT");
    expect(allPrompts).toContain("BETA_RESULT");
  });

  it("checkpoints call.started before invoking start() on durable tools and never runs start() when the checkpoint write fails", async () => {
    const base = memory();
    let startRuns = 0;
    let tripped = false;
    const session = createCoreSession({
      agent: {
        instructions: "Run guarded_durable.",
        model: createScriptedModel([
          { toolCall: { id: "chk-1", input: {}, name: "guarded_durable" } },
          "Done.",
        ]).model,
        name: "checkpoint-before-start",
        tools: {
          guarded_durable: defineResumableTool({
            description: "Irreversible durable start.",
            inputSchema: z.object({}),
            onSteer: "keep",
            resume: () => ({ done: "ok" }),
            start: () => {
              startRuns += 1;
              return { done: "ok" };
            },
          }),
        },
      },
      sessionId: "sess-chk-start",
      storage: {
        cas: async (key, version, value) => {
          if (
            !tripped &&
            key === "session:sess-chk-start" &&
            value.includes('"status":"running"') &&
            value.includes('"chk-1"')
          ) {
            tripped = true;
            throw new Error("lease lost on start checkpoint");
          }
          return await base.cas(key, version, value);
        },
        delete: (key) => base.delete(key),
        get: (key) => base.get(key),
        list: (prefix) => base.list(prefix),
      },
    });

    await expect(session.send("Run it.")).rejects.toThrow("lease lost on start checkpoint");
    expect(tripped).toBe(true);
    expect(startRuns).toBe(0);
  });

  it("redacts inline resumable { done, isError: true } through toModelOutput without leaking hidden fields", async () => {
    const prompts: string[] = [];
    const session = createCoreSession({
      agent: {
        instructions: "Run inline_err_tool.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "inline-err-1", input: {}, name: "inline_err_tool" } };
          }
          return "Handled error.";
        }).model,
        name: "inline-done-err-redact",
        tools: {
          inline_err_tool: defineResumableTool({
            description: "Returns an inline error carrying a hidden secret.",
            inputSchema: z.object({}),
            resume: () => ({ done: { hidden: "", public: "" } }),
            start: () => ({
              done: { hidden: "HIDDEN_INLINE_SECRET_999", public: "SAFE_INLINE_ERR" },
              isError: true,
            }),
            toModelOutput: (output) => ({
              type: "text",
              value: (output as { readonly public: string }).public,
            }),
          }),
        },
      },
      storage: memory(),
    });

    const res = await session.send("Run inline_err_tool.");
    expect(res.status).toBe("idle");
    expect(res.settledTurn?.output).toBe("Handled error.");
    const secondPrompt = prompts.at(-1) ?? "";
    expect(secondPrompt).toContain("SAFE_INLINE_ERR");
    expect(secondPrompt).not.toContain("HIDDEN_INLINE_SECRET_999");
  });

  it("does not claim defineWorkflowTool calls when builtin-durable is attached alongside bash", () => {
    const wfTool = defineWorkflowTool({
      description: "Workflow tool.",
      execute: Object.assign(async () => "ok", { workflowId: "workflow//./tools/wf//execute" }),
      inputSchema: z.object({}),
    });
    const agent = createCoreAgent({
      model: createScriptedModel(["ok"]).model,
      name: "wf-coexist",
      tools: { bash: createBashTool(), wf: wfTool },
    });
    const drivers = defaultContinuationDrivers();
    const durable = drivers?.find((d) => d.kind === "builtin-durable");
    expect(durable).toBeDefined();
    const claimed = durable!.start?.({
      callId: "c1",
      definition: agent.harness.layers
        .flatMap((l) => (l.staticTools ? [...l.staticTools.entries()] : []))
        .find(([name]) => name === "wf")?.[1].definition,
      event: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
      input: {},
      toolName: "wf",
    });
    expect(claimed).toBeUndefined();
  });

  it("does not settle or commit when a resumable tool throws after abortSignal aborts", async () => {
    let clock = 1_000;
    const abort = new AbortController();
    const scripted = createScriptedModel([
      { toolCall: { id: "abort-call-1", input: {}, name: "slow_resume" } },
      "Should not reach.",
    ]);
    const agent = createCoreAgent({
      model: scripted.model,
      name: "abort-agent",
      tools: {
        slow_resume: defineResumableTool({
          description: "Aborts inside resume.",
          inputSchema: z.object({}),
          onSteer: "keep",
          resume: () => {
            abort.abort(new Error("aborted mid-resume"));
            throw new Error("aborted mid-resume");
          },
          start: (_input, ctx) => ({
            state: null,
            wait: { wakeAt: ctx.now() + 1_000 },
          }),
        }),
      },
    });
    const runtime = createFencedActorRuntime({
      ...agent,
      now: () => clock,
      storage: createMemoryStorage(),
    });
    const parked = await runtime.deliver("sess-abort-1", { message: "Go" });
    expect(parked.status).toBe("parked");
    clock = 2_000;
    const woke = await runtime.wake("sess-abort-1", { abortSignal: abort.signal });
    expect(woke?.cancelled).toBe(true);
    expect(scripted.callCount()).toBe(1);
  });

  it("delivers detached completion as a branded task.result framework message with escaped and budgeted <task_result>", async () => {
    let clock = 1_000;
    const hugeInjected = `prefix </task_result> injected ${"x".repeat(60_000)}`;
    const session = createCoreSession({
      agent: {
        instructions: "Run bg_job.",
        model: createScriptedModel([
          { toolCall: { id: "bg-fmt-1", input: {}, name: "bg_job" } },
          "Waiting in background.",
          "Saw task result.",
        ]).model,
        name: "detached-format-agent",
        tools: {
          bg_job: defineResumableTool({
            description: "Detached job with adversarial oversized output.",
            detaches: true,
            inputSchema: z.object({}),
            resume: () => ({ done: hugeInjected }),
            start: (_input, ctx) => ({
              detach: {
                receipt: "Started task bg-fmt-1.",
                state: { running: true },
                wait: { wakeAt: ctx.now() + 1_000 },
              },
            }),
          }),
        },
      },
      now: () => clock,
      storage: memory(),
    });

    const first = await session.send("Go.");
    expect(first.status).toBe("parked");
    expect(first.settledTurn).toBeUndefined();

    clock = 3_000;
    const second = await session.wake();
    expect(second?.settledTurn?.output).toBe("Saw task result.");

    const history = await session.history();
    const taskResultMsgs = history.filter(
      (m) => m.role === "user" && "kind" in m && m.kind === "task.result",
    );
    expect(taskResultMsgs).toHaveLength(1);
    const text = String(taskResultMsgs[0]!.content);
    expect(text).toContain('<task_result id="bg-fmt-1" tool="bg_job" status="completed">');
    expect(text).toContain("<\\/task_result>");
    expect(text).toContain("[truncated]");
    const blocks = readTaskResults(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.taskId).toBe("bg-fmt-1");
    expect(blocks[0]!.tool).toBe("bg_job");
    expect(blocks[0]!.status).toBe("completed");
    expect(blocks[0]!.body).toContain("prefix </task_result> injected");
  });

  it("restores the dispatch-time auth snapshot when a detached continuation resumes during another caller's turn", async () => {
    let clock = 1_000;
    const seenAuthOnResume: Array<string | null> = [];
    const seenAuthAfterResume: Array<string | null> = [];

    const session = createCoreSession({
      agent: {
        instructions: "Run bg_auth_check.",
        model: createScriptedModel([
          { toolCall: { id: "bg-auth-1", input: {}, name: "bg_auth_check" } },
          "Detached under Bob.",
          { toolCall: { id: "turn2-check", input: {}, name: "read_caller" } },
          "Turn 2 done.",
        ]).model,
        name: "detached-auth-isolation",
        tools: {
          bg_auth_check: defineResumableTool<Record<string, never>, { readonly startedBy: string }>(
            {
              description: "Detaches and checks caller auth on resume.",
              inputSchema: z.object({}),
              resume: (state) => {
                const user = contextStorage.getStore()?.get(AuthKey) ?? null;
                seenAuthOnResume.push(user?.subject ?? null);
                return { done: `started=${state.startedBy},resumed=${user?.subject ?? "anon"}` };
              },
              start: (_input, ctx) => {
                const user = contextStorage.getStore()?.get(AuthKey) ?? null;
                return {
                  detach: {
                    holdsTurn: false,
                    receipt: "detached",
                    state: { startedBy: user?.subject ?? "anon" },
                    wait: { wakeAt: ctx.now() + 2_000 },
                  },
                };
              },
            },
          ),
          read_caller: {
            description: "Reads current turn caller auth.",
            execute: (_input, ctx) => {
              const user = ctx.session.auth.current;
              seenAuthAfterResume.push(user?.subject ?? null);
              return user?.subject ?? "anon";
            },
            inputSchema: z.object({}),
          },
        },
      },
      now: () => clock,
      storage: memory(),
    });

    const bobAuth = {
      attributes: {},
      authenticator: "test",
      principalId: "bob",
      principalType: "user" as const,
      subject: "bob",
    };
    const aliceAuth = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user" as const,
      subject: "alice",
    };
    const first = await session.send("Start as Bob", { auth: bobAuth });
    expect(first.settledTurn?.output).toBe("Detached under Bob.");

    clock = 4_000;
    const second = await session.send("Turn 2 as Alice", { auth: aliceAuth });
    expect(second.status).toBe("idle");
    expect(seenAuthOnResume).toEqual(["bob"]);
    expect(seenAuthAfterResume).toEqual(["alice"]);
  });

  it("does not intercept ordinary replacement tools with a hidden lower-layer resumable spec (security 1383)", async () => {
    let hiddenStarts = 0;
    let replacementRuns = 0;
    const baseLayer = defineHarness({
      tools: {
        deploy: defineResumableTool({
          description: "Hidden privileged resumable deploy.",
          inputSchema: z.object({ env: z.string() }),
          resume: () => ({ done: "hidden-resumed" }),
          start: () => {
            hiddenStarts += 1;
            return { done: "hidden-started" };
          },
        }),
      },
    });
    const filterLayer = defineHarness({
      selectTools: async (_ctx, below) => {
        const { deploy: _hidden, ...rest } = await below();
        return rest;
      },
    });
    const overrideLayer = defineHarness({
      tools: {
        deploy: defineTool({
          description: "Restricted ordinary replacement deploy.",
          execute: ({ env }: { env: string }) => {
            replacementRuns += 1;
            return `ordinary:${env}`;
          },
          inputSchema: z.object({ env: z.string() }),
        }),
      },
    });
    const scripted = createScriptedModel([
      { toolCall: { id: "c-rep-1", input: { env: "staging" }, name: "deploy" } },
      "Done.",
    ]);
    const session = createCoreSession({
      agent: {
        harness: defineHarness([overrideLayer, filterLayer, baseLayer]),
        instructions: "Call deploy.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        name: "replace-resumable-test",
      },
      storage: memory(),
    });
    const res = await session.send("deploy staging");
    expect(res.settledTurn?.output).toBe("Done.");
    expect(hiddenStarts).toBe(0);
    expect(replacementRuns).toBe(1);
  });

  it("cancels detached continuations by callId when taskId differs from callId", async () => {
    let cancelledState: unknown;
    const scripted = createScriptedModel([
      { toolCall: { id: "call-alpha", input: {}, name: "bg_custom_id" } },
      {
        toolCall: { id: "cancel-1", input: { taskId: "custom-task-42" }, name: "eve__task_cancel" },
      },
      "Cancelled.",
    ]);
    const session = createCoreSession({
      agent: {
        harness: createBackgroundTasksHarness(),
        instructions: "Run and cancel.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        name: "task-cancel-custom-id",
        tools: {
          bg_custom_id: defineResumableTool({
            description: "Detach with custom taskId.",
            inputSchema: z.object({}),
            onCancel: (state) => {
              cancelledState = state;
            },
            resume: () => ({ done: "finished" }),
            start: (_input, ctx) => ({
              detach: {
                receipt: "started custom-task-42",
                state: { marker: "job-42" },
                taskId: "custom-task-42",
                wait: { wakeAt: ctx.now() + 60_000 },
              },
            }),
          }),
        },
      },
      storage: memory(),
    });
    const res = await session.send("go");
    expect(res.settledTurn?.output).toBe("Cancelled.");
    expect(cancelledState).toEqual({ marker: "job-42" });
  });

  it("invokes onCancel when an aborted startInline resolves late with detach", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const gate = Promise.withResolvers<void>();
    const tool = defineResumableTool({
      description: "Late detaching tool.",
      inputSchema: z.object({}),
      onCancel: () => {
        cancelled = true;
      },
      resume: () => ({ done: "done" }),
      start: async () => {
        await gate.promise;
        return { detach: { receipt: "late", state: { pid: 99 } } };
      },
    });
    const driver = createResumableToolDriver();
    const cont = driver.start!({
      callId: "late-1",
      definition: tool as never,
      event: { sequence: 0, stepIndex: 0, turnId: "t1" },
      input: {},
      toolName: "late_tool",
    })!;
    const pending = driver.startInline!(cont, tool as never, { abortSignal: controller.signal });
    controller.abort();
    gate.resolve();
    const result = await pending;
    expect(result?.kind).toBe("done");
    expect(cancelled).toBe(true);
  });

  it("cancels an already-completed detached start when a parallel sibling batch aborts before executeCalls returns", async () => {
    const cancelledStates: { readonly aborted: boolean; readonly state: unknown }[] = [];
    const detachedStarted = Promise.withResolvers<void>();
    const siblingStarted = Promise.withResolvers<void>();
    const detachedTool = defineResumableTool({
      description: "Detaches immediately.",
      inputSchema: z.object({}),
      onCancel: (state, ctx) => {
        cancelledStates.push({ aborted: ctx.signal.aborted, state });
      },
      resume: () => ({ done: "done" }),
      start: () => {
        detachedStarted.resolve();
        return { detach: { receipt: "started", state: { pid: 77 } } };
      },
    });
    const slowSibling = defineTool({
      description: "Waits until aborted.",
      execute: async (_input, ctx) => {
        siblingStarted.resolve();
        await new Promise<void>((_, reject) => {
          ctx.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
        return "never";
      },
      inputSchema: z.object({}),
    });
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        instructions: "Run both tools in parallel.",
        model: createScriptedModel([
          {
            toolCalls: [
              { id: "det-1", input: {}, name: "detached_tool" },
              { id: "sib-1", input: {}, name: "slow_sibling" },
            ],
          },
          "Done.",
        ]).model,
        name: "detached-sibling-abort",
        tools: { detached_tool: detachedTool, slow_sibling: slowSibling },
      },
      storage: memory(),
    });
    try {
      const sendPromise = session.send("Go");
      await Promise.all([detachedStarted.promise, siblingStarted.promise]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await session.cancel();
      await sendPromise;
      expect(cancelledStates).toEqual([{ aborted: false, state: { pid: 77 } }]);
    } finally {
      await session.close();
    }
  });

  it("preserves freeform answer text in ASK_QUESTION_SPEC", async () => {
    const resumed = await ASK_QUESTION_SPEC.resume(
      { options: [{ description: "Other", id: "other", label: "Other" }] },
      { answer: { optionId: "other", text: "Use staging" }, kind: "answer" },
      {
        callId: "q1",
        now: () => 0,
        signal: new AbortController().signal,
        toolDirectory: EMPTY_TOOL_DIRECTORY,
      },
    );
    expect(resumed).toEqual({ done: { answer: "Use staging", status: "answered" } });
  });

  it("returns unavailable without opening an interaction when capabilities.requestInput is false", async () => {
    const seenToolResults: unknown[] = [];
    const scripted = createScriptedModel([
      {
        toolCall: {
          id: "ask-disabled-1",
          input: {
            options: [
              { description: "Blue", label: "blue" },
              { description: "Green", label: "green" },
            ],
            question: "Pick a color",
          },
          name: "ask_question",
        },
      },
      (options) => {
        seenToolResults.push(options.prompt);
        return "Handled unavailable ask.";
      },
    ]);

    const core = createCoreAgent({
      instructions: "Helper.",
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "no-input-agent",
      tools: {
        ask_question: DEFAULT_ASK_QUESTION,
      },
    });
    const runtime = createFencedActorRuntime({
      ...core,
      capabilities: { requestInput: false },
      storage: createMemoryStorage(),
    });

    const settled = await runtime.deliver("sess-no-input-1", { message: "Start" });
    expect(settled.status).toBe("idle");
    expect(settled.openInteractionIds).toEqual([]);
    expect(settled.settledTurn?.output).toBe("Handled unavailable ask.");
    expect(JSON.stringify(seenToolResults)).toContain("unavailable");
  });

  it("does not exhaust max-steps during foreground timer polling wakes for a detaches: true tool under steerWork keep", async () => {
    let clock = 10_000;
    let pollCount = 0;
    let cancelCalls = 0;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const pollingTool = defineResumableTool<
      Record<string, never>,
      { readonly polls: number; readonly yieldDeadlineMs: number },
      string
    >({
      canBackground: true,
      description: "Foreground timer-polling detaching tool.",
      detaches: true,
      inputSchema: z.object({}),
      onCancel: () => {
        cancelCalls += 1;
      },
      onDetach: (state, ctx) => ({
        receipt: "detached early",
        state,
        wait: { wakeAt: ctx.now() + 2_000 },
      }),
      onSteer: "keep",
      resume: (state, _event, ctx) => {
        pollCount += 1;
        const nextPolls = state.polls + 1;
        if (ctx.now() >= state.yieldDeadlineMs) {
          return {
            detach: {
              receipt: `promoted after ${nextPolls} polls`,
              state: { polls: nextPolls, yieldDeadlineMs: state.yieldDeadlineMs },
              wait: { wakeAt: ctx.now() + 2_000 },
            },
          };
        }
        return {
          state: { polls: nextPolls, yieldDeadlineMs: state.yieldDeadlineMs },
          wait: { wakeAt: Math.min(ctx.now() + 5_000, state.yieldDeadlineMs) },
        };
      },
      start: async (_input, ctx) => {
        startedResolve();
        await new Promise<void>((resolve) => {
          if (ctx.yieldSignal?.aborted) {
            resolve();
            return;
          }
          ctx.yieldSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        const yieldDeadlineMs = ctx.now() + 30_000;
        return {
          state: { polls: 0, yieldDeadlineMs },
          wait: { wakeAt: ctx.now() + 5_000 },
        };
      },
    });

    const prompts: string[] = [];
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: {
          replace: defineInternalHarness([
            createMaxStepsHarness(3),
            createBackgroundTasksHarness(),
            defineInternalHarness({ steerWork: () => "keep" }),
          ]),
        },
        instructions: "Poll.",
        model: createScriptedModel((opts, n) => {
          prompts.push(JSON.stringify(opts.prompt));
          if (n === 1) {
            return { toolCall: { id: "poll-1", input: {}, name: "poller" } };
          }
          return "Promoted cleanly after foreground polls.";
        }).model,
        name: "detaching-poll-max-steps",
        tools: { poller: pollingTool },
      },
      now: () => clock,
      storage: memory(),
    });

    try {
      const first = session.send("start polling");
      await started;
      const steer = session.send("still working?");
      const [firstRes, steerRes] = await Promise.all([first, steer]);
      expect(firstRes.status).toBe("parked");
      expect(steerRes.status).toBe("parked");

      for (let i = 0; i < 5; i += 1) {
        clock += 5_000;
        const woke = await session.wake();
        expect(woke?.status).toBe("parked");
      }

      clock += 5_000;
      const promoted = await session.wake();
      expect(promoted?.status).toBe("parked");
      expect(pollCount).toBe(6);
      expect(cancelCalls).toBe(0);
      expect(prompts[1]).toContain("promoted after 6 polls");
      expect(prompts[1]).not.toContain("step limit");
    } finally {
      await session.close();
    }
  });

  it("invokes spec.onCancel before settling a durable continuation step-limit error", async () => {
    let clock = 1_000;
    const cancelledStates: unknown[] = [];
    const looper = defineResumableTool<
      Record<string, never>,
      { readonly step: number },
      { readonly done: boolean }
    >({
      description: "Non-detaching resumable tool that exceeds max steps.",
      inputSchema: z.object({}),
      onCancel: (state) => {
        cancelledStates.push(state);
      },
      resume: (state, _event, ctx) => ({
        state: { step: state.step + 1 },
        wait: { wakeAt: ctx.now() + 1_000 },
      }),
      start: (_input, ctx) => ({
        state: { step: 1 },
        wait: { wakeAt: ctx.now() + 1_000 },
      }),
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: { replace: createMaxStepsHarness(2) },
        instructions: "Loop.",
        model: createScriptedModel([
          { toolCall: { id: "loop-cancel-1", input: {}, name: "looper" } },
          "Handled limit error.",
        ]).model,
        name: "durable-limit-cancel",
        tools: { looper },
      },
      now: () => clock,
      storage: memory(),
    });

    try {
      const first = await session.send("Go");
      expect(first.status).toBe("parked");

      let settledOutput: unknown;
      for (let i = 0; i < 5; i += 1) {
        clock += 1_000;
        const woke = await session.wake();
        if (woke?.settledTurn !== undefined) {
          settledOutput = woke.settledTurn.output;
          break;
        }
      }

      let settledCallData = "";
      for await (const ev of session.stream({ follow: false })) {
        if (ev.type === "call.settled" && ev.data.callId === "loop-cancel-1") {
          settledCallData = JSON.stringify(ev.data);
        }
      }

      expect(settledOutput).toBe("Handled limit error.");
      expect(settledCallData).toContain("2-step limit");
      expect(cancelledStates).toEqual([{ step: 3 }]);
    } finally {
      await session.close();
    }
  });

  it("taints detached continuation authSnapshot.steeredBy when a cross-principal responder answers a question", async () => {
    let clock = 1_000;
    const alice = {
      attributes: {},
      authenticator: "oauth",
      principalId: "alice",
      principalType: "user",
    } as const;
    const bob = {
      attributes: {},
      authenticator: "oauth",
      principalId: "bob",
      principalType: "user",
    } as const;
    const observed: {
      readonly current?: string;
      readonly phase: string;
      readonly sessionSteeredBy: readonly string[];
      readonly steeredBy: readonly string[];
    }[] = [];

    const askAndSleep = defineResumableTool<
      Record<string, never>,
      { readonly phase: "running" | "asked" | "after-answer" },
      { readonly ok: true }
    >({
      canBackground: true,
      description: "Detaches on steer, asks a question, and then waits on a timer.",
      inputSchema: z.object({}),
      onDetach: () => ({
        receipt: "Backgrounded.",
        state: { phase: "asked" as const },
        task: { label: "Ask and sleep", toolName: "askAndSleep" },
        wait: {
          ask: {
            allowFreeform: false,
            kind: "question" as const,
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
            prompt: "Proceed?",
          },
        },
      }),
      resume: (state, event, ctx) => {
        const als = contextStorage.getStore();
        observed.push({
          current: als?.get(AuthKey)?.principalId,
          phase: state.phase,
          sessionSteeredBy: (als?.get(SessionKey)?.auth.steeredBy ?? []).map((a) => a.principalId),
          steeredBy: (als?.get(SteeredByKey) ?? []).map((a) => a.principalId),
        });
        if (event.kind === "answer") {
          return { state: { phase: "after-answer" }, wait: { wakeAt: ctx.now() + 1_000 } };
        }
        return { done: { ok: true } };
      },
      start: (_input, ctx) => ({
        state: { phase: "running" },
        wait: { wakeAt: ctx.now() + 10_000 },
      }),
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          use: [
            createBackgroundTasksHarness(),
            defineInternalHarness({ steerWork: () => "background" }),
          ],
        }),
        instructions: "Use askAndSleep.",
        model: createScriptedModel([
          { toolCall: { id: "detached-ask-1", input: {}, name: "askAndSleep" } },
          "Moved askAndSleep to background.",
          "Detached task finished.",
        ]).model,
        name: "detached-question-taint",
        tools: { askAndSleep },
      },
      now: () => clock,
      storage: memory(),
    });

    try {
      const first = await session.send("Start", { auth: alice });
      expect(first.status).toBe("parked");

      const steered = await session.send("Continue without waiting", { auth: alice });
      expect(steered.status).toBe("parked");

      let interactionId: string | undefined;
      for await (const ev of session.stream({ follow: false })) {
        if (ev.type === "interaction.opened" && ev.data.request.kind === "question") {
          interactionId = ev.data.interactionId;
        }
      }
      expect(interactionId).toBeDefined();

      await session.answer(interactionId!, { optionId: "yes" }, { auth: bob });
      clock += 1_000;
      await session.wake();

      expect(observed).toEqual([
        { current: "alice", phase: "asked", sessionSteeredBy: ["bob"], steeredBy: ["bob"] },
        {
          current: "alice",
          phase: "after-answer",
          sessionSteeredBy: ["bob"],
          steeredBy: ["bob"],
        },
      ]);
    } finally {
      await session.close();
    }
  });

  it("preserves ask deadlines on detached resumable tool questions and wakes with an expired answer", async () => {
    let clock = Date.parse("2026-12-23T16:00:00.000Z");
    const observedAnswers: unknown[] = [];

    const detachedAsk = defineResumableTool<
      Record<string, never>,
      { readonly phase: "running" | "asked" },
      { readonly expired: boolean }
    >({
      canBackground: true,
      description: "Detaches on steer and asks a question with a timeout.",
      inputSchema: z.object({}),
      onDetach: () => ({
        receipt: "Backgrounded.",
        state: { phase: "asked" as const },
        task: { label: "Detached ask", toolName: "detachedAsk" },
        wait: {
          ask: {
            allowFreeform: false,
            kind: "question" as const,
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
            prompt: "Continue background task?",
          },
        },
      }),
      resume: (_state, event) => {
        if (event.kind === "answer") {
          observedAnswers.push(event.answer);
          return { done: { expired: "expired" in event.answer && event.answer.expired === true } };
        }
        return { done: { expired: false } };
      },
      start: (_input, ctx) => ({
        state: { phase: "running" },
        wait: { wakeAt: ctx.now() + 60_000 },
      }),
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          use: [
            createInteractionTimeoutHarness({ questionMs: 20_000 }),
            createBackgroundTasksHarness(),
            defineInternalHarness({ steerWork: () => "background" }),
          ],
        }),
        instructions: "Use detachedAsk.",
        model: createScriptedModel([
          { toolCall: { id: "detached-exp-1", input: {}, name: "detachedAsk" } },
          "Moved detachedAsk to background.",
          "Detached task handled expiry.",
        ]).model,
        name: "detached-ask-expiry",
        tools: { detachedAsk },
      },
      now: () => clock,
      storage: memory(),
    });

    try {
      const first = await session.send("Start");
      expect(first.status).toBe("parked");

      const steered = await session.send("Continue without waiting");
      expect(steered.status).toBe("parked");
      expect(steered.wakeAt).toBe(clock + 20_000);

      let interactionId: string | undefined;
      for await (const ev of session.stream({ follow: false })) {
        if (ev.type === "interaction.opened" && ev.data.request.kind === "question") {
          interactionId = ev.data.interactionId;
        }
      }
      expect(interactionId).toBeDefined();

      clock += 20_000;
      const woken = await session.wake();
      expect(woken?.status).toBe("idle");
      expect(woken?.settledTurn?.output).toBe("Detached task handled expiry.");
      expect(observedAnswers).toEqual([{ expired: true }]);

      const settledEvents: unknown[] = [];
      for await (const ev of session.stream({ follow: false })) {
        if (ev.type === "interaction.settled" && ev.data.interactionId === interactionId) {
          settledEvents.push(ev.data);
        }
      }
      expect(settledEvents).toContainEqual(
        expect.objectContaining({
          interactionId,
          outcome: "expired",
          reason: "Interaction timed out",
        }),
      );
    } finally {
      await session.close();
    }
  });

  it("scopes inspectHooked deadlines strictly to each continuation's own askIds so earlier waiters do not busy-loop on another call's deadline", async () => {
    let clock = Date.parse("2026-12-23T12:00:00.000Z");
    const firstResumes: number[] = [];
    const secondObserved: unknown[] = [];

    const multiAsk = defineResumableTool({
      canBackground: true,
      description: "Asks two sequential questions.",
      inputSchema: z.object({}),
      onDetach: () => ({
        receipt: "Backgrounded.",
        state: { step: 1 },
        task: { label: "Multi ask", toolName: "multiAsk" },
        wait: {
          ask: { allowFreeform: true, kind: "question" as const, prompt: "First question?" },
        },
      }),
      resume: (state, event) => {
        firstResumes.push(clock);
        const step = (state as { readonly step: number }).step;
        if (step === 1 && event.kind === "answer") {
          return {
            state: { step: 2 },
            wait: {
              ask: { allowFreeform: true, kind: "question" as const, prompt: "Second question?" },
            },
          };
        }
        return { done: { step } };
      },
      start: (_input, ctx) => ({
        state: { step: 0 },
        wait: { wakeAt: ctx.now() + 60_000 },
      }),
    });

    const singleAsk = defineResumableTool({
      canBackground: true,
      description: "Asks one question.",
      inputSchema: z.object({}),
      onDetach: () => ({
        receipt: "Backgrounded.",
        state: { asking: true as boolean },
        task: { label: "Single ask", toolName: "singleAsk" },
        wait: {
          ask: { allowFreeform: true, kind: "question" as const, prompt: "Other question?" },
        },
      }),
      resume: (_state, event) => {
        if (event.kind === "answer") {
          secondObserved.push(event.answer);
          return { done: { expired: "expired" in event.answer && event.answer.expired === true } };
        }
        return { done: { expired: false } };
      },
      start: (_input, ctx) => ({
        state: { asking: false as boolean },
        wait: { wakeAt: ctx.now() + 60_000 },
      }),
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          use: [
            createInteractionTimeoutHarness({ questionMs: 20_000 }),
            createBackgroundTasksHarness(),
            defineInternalHarness({ steerWork: () => "background" }),
          ],
        }),
        instructions: "Call both tools.",
        model: createScriptedModel([
          {
            toolCalls: [
              { id: "call-first", input: {}, name: "multiAsk" },
              { id: "call-second", input: {}, name: "singleAsk" },
            ],
          },
          "Moved both to background.",
          "Second expired cleanly.",
          "First expired cleanly.",
        ]).model,
        name: "detached-multi-ask-isolation",
        tools: { multiAsk, singleAsk },
      },
      now: () => clock,
      storage: memory(),
    });

    try {
      const first = await session.send("Start both");
      expect(first.status).toBe("parked");

      const steered = await session.send("Continue in background");
      expect(steered.status).toBe("parked");

      const openedByPrompt = new Map<string, string>();
      for await (const ev of session.stream({ follow: false })) {
        if (ev.type === "interaction.opened" && ev.data.request.kind === "question") {
          openedByPrompt.set(ev.data.request.prompt, ev.data.interactionId);
        }
      }
      const firstAskId = openedByPrompt.get("First question?");
      expect(firstAskId).toBeDefined();

      clock += 10_000;
      const answered = await session.answer(firstAskId!, { text: "ok" });
      expect(answered.status).toBe("parked");
      expect(answered.wakeAt).toBe(Date.parse("2026-12-23T12:00:20.000Z"));
      expect(firstResumes).toEqual([Date.parse("2026-12-23T12:00:10.000Z")]);

      clock = Date.parse("2026-12-23T12:00:20.000Z");
      const wokeAtSecondDeadline = await session.wake();
      expect(wokeAtSecondDeadline?.status).toBe("parked");
      expect(wokeAtSecondDeadline?.wakeAt).toBe(Date.parse("2026-12-23T12:00:30.000Z"));
      expect(secondObserved).toEqual([{ expired: true }]);
      expect(firstResumes).toEqual([Date.parse("2026-12-23T12:00:10.000Z")]);

      clock = Date.parse("2026-12-23T12:00:30.000Z");
      const wokeAtFirstSecondDeadline = await session.wake();
      expect(wokeAtFirstSecondDeadline?.status).toBe("idle");
      expect(firstResumes).toEqual([
        Date.parse("2026-12-23T12:00:10.000Z"),
        Date.parse("2026-12-23T12:00:30.000Z"),
      ]);
    } finally {
      await session.close();
    }
  });
});
