import { describe, expect, it } from "vitest";
import { z } from "zod";

import { coreToolDefinition } from "#definitions/harness/context.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { memory } from "#embed/core-session.js";
import { backgroundTasksHarness } from "#execution/tasks/harness.js";
import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { parseSessionRecord, sessionStorageKey } from "#hosts/fenced/session-record.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { defineBatchResumableTool } from "#public/internal/index.js";
import { coreTestSession, toolResultValue } from "#testing/core-session.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const serviceSchema = z.object({ service: z.string() });

describe("resumable tools on createCoreSession (unit)", () => {
  it("zero-tax fast path: settles { done } directly from start() without persisting any continuation", async () => {
    const disk = memory();
    let continuationWrites = 0;
    const storage = {
      ...disk,
      cas: async (key: string, version: string | null, value: string) => {
        if (key.startsWith("session:") && value.includes("builtin-durable")) {
          continuationWrites += 1;
        }
        return await disk.cas(key, version, value);
      },
    };
    let resumeCalls = 0;

    const session = coreTestSession({
      agent: {
        name: "fast-path-agent",
        tools: {
          quick_cmd: defineResumableTool<{ readonly cmd: string }, null>({
            description: "Fast-path command.",
            inputSchema: z.object({ cmd: z.string() }),
            resume: () => {
              resumeCalls += 1;
              return { done: "unexpected" };
            },
            start: ({ cmd }) => ({ done: { ok: true, out: `ran:${cmd}` } }),
          }),
        },
      },
      steps: [
        { toolCall: { id: "fast-1", input: { cmd: "echo hi" }, name: "quick_cmd" } },
        (options) => `result:${JSON.stringify(toolResultValue(options, "fast-1") ?? null)}`,
      ],
      storage,
    });

    const settled = await session.send("Run echo hi");
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe('result:{"ok":true,"out":"ran:echo hi"}');
    expect(continuationWrites).toBe(0);
    expect(resumeCalls).toBe(0);
  });

  it("completes sleeping resumable tools and dynamically resolved resumable tools", async () => {
    let clock = 1_000;
    const dynamicLayer: HarnessLayer = {
      id: "test.dynamic-resumable",
      label: "dynamic resumable tool",
      resolveTools: async (_run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        entries.set("dynamic_deploy", {
          definition: coreToolDefinition(
            "dynamic_deploy",
            defineResumableTool<{ readonly service: string }>({
              description: "Dynamic resumable tool with sleep.",
              inputSchema: serviceSchema,
              onSteer: "keep",
            }),
          ),
          source: "tool:dynamic_deploy",
        });
        return { ...lower, entries };
      },
    };

    const deploySpec = {
      resume: ({ service }: { readonly service: string }) => ({
        done: { digest: `deployed-${service}`, service },
      }),
      start: ({ service }: { readonly service: string }, ctx: { now(): number }) => ({
        state: { service },
        wait: { wakeAt: ctx.now() + 20 },
      }),
    };
    const dynamicSpec = {
      resume: ({ service }: { readonly service: string }) => ({
        done: { dynamic: true, service },
      }),
      start: ({ service }: { readonly service: string }, ctx: { now(): number }) => ({
        state: { service },
        wait: { wakeAt: ctx.now() + 20 },
      }),
    };

    const session = coreTestSession({
      agent: {
        name: "durable-deploy-core",
        preLayers: [dynamicLayer],
        tools: {
          deploy_service: defineResumableTool<
            { readonly service: string },
            { readonly service: string }
          >({
            description: "Parks through a short sleep and returns digest.",
            inputSchema: serviceSchema,
            onSteer: "keep",
            ...deploySpec,
          }),
        },
      },
      continuations: [
        createResumableToolDriver(
          { deploy_service: deploySpec, dynamic_deploy: dynamicSpec },
          { now: () => clock },
        ),
      ],
      now: () => clock,
      steps: [
        { toolCall: { id: "c-deploy", input: { service: "billing" }, name: "deploy_service" } },
        (options) => `deploy:${JSON.stringify(toolResultValue(options, "c-deploy") ?? null)}`,
        { toolCall: { id: "c-dyn", input: { service: "checkout" }, name: "dynamic_deploy" } },
        (options) => `dynamic:${JSON.stringify(toolResultValue(options, "c-dyn") ?? null)}`,
      ],
    });

    const p1 = await session.send("Deploy billing.");
    expect(p1.status).toBe("parked");
    expect(p1.wakeAt).toBe(1_020);
    clock = 1_020;
    expect((await session.wake())?.settledTurn?.output).toBe(
      'deploy:{"digest":"deployed-billing","service":"billing"}',
    );

    const p2 = await session.send("Deploy checkout dynamically.");
    expect(p2.status).toBe("parked");
    expect(p2.wakeAt).toBe(1_040);
    clock = 1_040;
    expect((await session.wake())?.settledTurn?.output).toBe(
      'dynamic:{"dynamic":true,"service":"checkout"}',
    );
  });

  it("enforces approval: always() on defineResumableTool, starting only after approval and never after denial", async () => {
    let gatedStarts = 0;
    const makeSession = () =>
      coreTestSession({
        agent: {
          name: "gated-resumable",
          tools: {
            gated_deploy: defineResumableTool<{ readonly service: string }, null>({
              approval: always(),
              description: "Approval-gated resumable deploy.",
              inputSchema: serviceSchema,
              resume: () => ({ done: null }),
              start: ({ service }) => {
                gatedStarts += 1;
                return { done: { deployed: service } };
              },
            }),
          },
        },
        steps: [
          { toolCall: { id: "g-1", input: { service: "payments" }, name: "gated_deploy" } },
          (options) => `out:${JSON.stringify(toolResultValue(options, "g-1") ?? null)}`,
        ],
      });

    const denied = makeSession();
    expect((await denied.send("Deploy payments")).status).toBe("parked");
    expect(gatedStarts).toBe(0);
    const [denyAsk] = await denied.pending();
    const denySettled = await denied.answer(denyAsk!.interactionId, { optionId: "deny" });
    expect(denySettled.status).toBe("idle");
    expect(gatedStarts).toBe(0);

    const approved = makeSession();
    expect((await approved.send("Deploy payments")).status).toBe("parked");
    expect(gatedStarts).toBe(0);
    const [approveAsk] = await approved.pending();
    const approveSettled = await approved.answer(approveAsk!.interactionId, {
      optionId: "approve",
    });
    expect(approveSettled.status).toBe("idle");
    expect(gatedStarts).toBe(1);
    expect(approveSettled.settledTurn?.output).toBe('out:{"deployed":"payments"}');
  });

  it("foreground { wait: { ask } } & { wait: { wakeAt } } respect onSteer: 'cancel' vs 'keep'", async () => {
    let clock = 1_000;
    let cancelCalledWith: unknown;

    const cancellable = coreTestSession({
      agent: {
        name: "steer-cancel-agent",
        tools: {
          wait_for_human: defineResumableTool<unknown, { readonly tag: string }>({
            description: "Ask human and cancel on steer.",
            inputSchema: z.object({}),
            onCancel: (state) => {
              cancelCalledWith = state;
              return { cancelled: true, tag: state.tag };
            },
            onSteer: "cancel",
            resume: (state, event) => ({
              done: {
                answer: event.kind === "answer" ? (event.answer.text ?? "") : "",
                tag: state.tag,
              },
            }),
            start: () => ({
              state: { tag: "confirm-deploy" },
              wait: { ask: { allowFreeform: false, prompt: "Proceed?" } },
            }),
          }),
        },
      },
      now: () => clock,
      steps: [
        { toolCall: { id: "ask-cancel", input: {}, name: "wait_for_human" } },
        (options) => `steered:${JSON.stringify(toolResultValue(options, "ask-cancel") ?? null)}`,
      ],
    });

    expect((await cancellable.send("Ask first")).status).toBe("parked");
    expect(await cancellable.pending()).toHaveLength(1);
    const steered = await cancellable.send("Actually stop.", { turnPolicy: "steer" });
    expect(steered.status).toBe("idle");
    expect(cancelCalledWith).toEqual({ tag: "confirm-deploy" });
    expect(steered.settledTurn?.output).toBe('steered:{"cancelled":true,"tag":"confirm-deploy"}');

    const kept = coreTestSession({
      agent: {
        name: "steer-keep-agent",
        tools: {
          critical_sleep: defineResumableTool<unknown, { readonly step: string }>({
            description: "Sleep that ignores steering.",
            inputSchema: z.object({}),
            onSteer: "keep",
            resume: ({ step }) => ({ done: { completed: step } }),
            start: (_input, ctx) => ({
              state: { step: "migrate" },
              wait: { wakeAt: ctx.now() + 5_000 },
            }),
          }),
        },
      },
      now: () => clock,
      steps: [
        { toolCall: { id: "keep-1", input: {}, name: "critical_sleep" } },
        (options) => `kept:${JSON.stringify(toolResultValue(options, "keep-1") ?? null)}`,
      ],
    });

    expect((await kept.send("Migrate")).wakeAt).toBe(6_000);
    const queued = await kept.send("Wait a second", { turnPolicy: "steer" });
    expect(queued.status).toBe("parked");
    expect(queued.wakeAt).toBe(6_000);
    clock = 6_000;
    const afterWake = await kept.wake();
    expect(afterWake?.status).toBe("idle");
    expect(afterWake?.settledTurn?.output).toBe('kept:{"completed":"migrate"}');
  });

  it("dynamic { detach } promotion: immediate receipt, steering immunity while parked, multi-poll wake, and completion delivery", async () => {
    let clock = 10_000;
    let polls = 0;

    const session = coreTestSession({
      agent: {
        name: "bash-detach-agent",
        tools: {
          run_cmd: defineResumableTool<
            { readonly cmd: string; readonly fast?: boolean },
            { readonly cmd: string; readonly pid: number; readonly pollCount: number }
          >({
            description: "Run shell command with fast-path done or slow-path detach.",
            inputSchema: z.object({ cmd: z.string(), fast: z.boolean().optional() }),
            resume: (state, _event, ctx) => {
              polls += 1;
              if (state.pollCount < 1) {
                return {
                  state: { ...state, pollCount: state.pollCount + 1 },
                  wait: { wakeAt: ctx.now() + 3_000 },
                };
              }
              return { done: { exitCode: 0, output: `finished:${state.cmd}`, pid: state.pid } };
            },
            start: ({ cmd, fast }, ctx) => {
              if (fast) return { done: { exitCode: 0, output: `fast:${cmd}` } };
              return {
                detach: {
                  receipt: `Still running (pid 4242); continuing in background.`,
                  state: { cmd, pid: 4242, pollCount: 0 },
                  wait: { wakeAt: ctx.now() + 2_000 },
                },
              };
            },
          }),
        },
      },
      now: () => clock,
      steps: [
        { toolCall: { id: "cmd-slow", input: { cmd: "npm test" }, name: "run_cmd" } },
        (options) => `receipt:${JSON.stringify(toolResultValue(options, "cmd-slow") ?? null)}`,
        "Sure, I can chat while tests run in the background.",
        "The background test suite finished cleanly!",
      ],
    });

    const first = await session.send("Run npm test");
    expect(first.status).toBe("parked");
    expect(first.settledTurn).toBeUndefined();
    expect(first.wakeAt).toBe(12_000);

    const midChat = await session.send("While that runs, say hi.");
    expect(midChat.status).toBe("parked");
    expect(midChat.settledTurn).toBeUndefined();
    expect(midChat.wakeAt).toBe(12_000);
    expect(polls).toBe(0);

    clock = 12_000;
    const poll1 = await session.wake();
    expect(polls).toBe(1);
    expect(poll1?.wakeAt).toBe(15_000);

    clock = 15_000;
    const completed = await session.wake();
    expect(polls).toBe(2);
    expect(completed?.status).toBe("idle");
    expect(completed?.wakeAt).toBeUndefined();
    expect(completed?.settledTurn?.output).toBe("The background test suite finished cleanly!");

    const raw = await session.storage.get(sessionStorageKey(session.sessionId));
    const rec = parseSessionRecord(raw!.value);
    const view = sessionView(storedProjection(rec.state), rec.state);
    expect(view.turn.detached ?? []).toEqual([]);
  });

  it("invokes onCancel(state) when an explicitly cancelled session has a parked detached task", async () => {
    let clock = 5_000;
    const killedPids: number[] = [];

    const session = coreTestSession({
      agent: {
        name: "detach-cancel-agent",
        tools: {
          run_bg: defineResumableTool<unknown, { readonly pid: number }>({
            description: "Detach a background process.",
            inputSchema: z.object({}),
            onCancel: (state) => {
              killedPids.push(state.pid);
            },
            resume: (state) => ({ done: { pid: state.pid } }),
            start: (_input, ctx) => ({
              detach: {
                receipt: "Running pid 9001 in background.",
                state: { pid: 9001 },
                wait: { wakeAt: ctx.now() + 30_000 },
              },
            }),
          }),
        },
      },
      now: () => clock,
      steps: [{ toolCall: { id: "bg-1", input: {}, name: "run_bg" } }, "Started pid 9001."],
    });

    const started = await session.send("Start background job");
    expect(started.status).toBe("parked");
    expect(started.settledTurn).toBeUndefined();
    expect(started.wakeAt).toBe(35_000);

    const cancelled = await session.cancel();
    expect(cancelled?.status).toBe("idle");
    expect(cancelled?.wakeAt).toBeUndefined();
    expect(killedPids).toEqual([9001]);
  });

  it("supports always-background { detach: { receipt, state } } with omitted wait", async () => {
    let resumed = false;
    const session = coreTestSession({
      agent: {
        name: "always-bg-agent",
        tools: {
          bg_job: defineResumableTool<unknown, { readonly job: string }>({
            description: "Always runs in background.",
            inputSchema: z.object({}),
            resume: ({ job }) => {
              resumed = true;
              return { done: { job, status: "complete" } };
            },
            start: () => ({
              detach: {
                receipt: "Queued job-7 in background.",
                state: { job: "job-7" },
              },
            }),
          }),
        },
      },
      steps: [
        { toolCall: { id: "bg-imm", input: {}, name: "bg_job" } },
        "Job queued and completed!",
      ],
    });

    const result = await session.send("Kick off job-7");
    expect(result.status).toBe("idle");
    expect(resumed).toBe(true);
    expect(result.settledTurn?.output).toBe("Job queued and completed!");
  });

  it("supports batched { wait: { callTools } } via defineBatchResumableTool", async () => {
    const session = coreTestSession({
      agent: {
        name: "batch-resumable-agent",
        tools: {
          double: defineTool({
            description: "Double a number.",
            execute: async ({ n }: { readonly n: number }) => ({ doubled: n * 2 }),
            inputSchema: z.object({ n: z.number() }),
          }),
          double_all: defineBatchResumableTool<{ readonly values: readonly number[] }, null>({
            description: "Double all values in a batch.",
            inputSchema: z.object({ values: z.array(z.number()) }),
            resume: (_state, event) => ({
              done:
                event.kind === "tools"
                  ? event.outcomes.map((o) => (o.ok ? o.value : { error: o.message }))
                  : [],
            }),
            start: ({ values }) => ({
              state: null,
              wait: {
                callTools: values.map((n, i) => ({
                  id: String(i),
                  input: { n },
                  kind: "call" as const,
                  name: "double",
                })),
              },
            }),
          }),
        },
      },
      steps: [
        { toolCall: { id: "batch-1", input: { values: [2, 5, 9] }, name: "double_all" } },
        (options) => `batch:${JSON.stringify(toolResultValue(options, "batch-1") ?? null)}`,
      ],
    });

    const settled = await session.send("Double 2, 5, 9");
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe('batch:[{"doubled":4},{"doubled":10},{"doubled":18}]');
  });

  it("fast-path { done } leaves eve__task_wait and eve__task_cancel hidden with backgroundTasksHarness", async () => {
    const offeredTools: string[][] = [];
    const session = coreTestSession({
      agent: {
        harness: backgroundTasksHarness,
        name: "fast-bash-style-agent",
        tools: {
          run_cmd: defineResumableTool<{ readonly cmd: string }, { readonly pid: number }>({
            description: "Run a shell command.",
            inputSchema: z.object({ cmd: z.string() }),
            resume: (state) => ({ done: { exitCode: 0, pid: state.pid } }),
            start: ({ cmd }) => ({ done: { exitCode: 0, stdout: `fast:${cmd}` } }),
          }),
        },
      },
      steps: [
        (opts) => {
          offeredTools.push((opts.tools ?? []).map((t) => t.name));
          return { toolCall: { id: "c-fast", input: { cmd: "echo hi" }, name: "run_cmd" } };
        },
        (opts) => {
          offeredTools.push((opts.tools ?? []).map((t) => t.name));
          return `done:${JSON.stringify(toolResultValue(opts, "c-fast") ?? null)}`;
        },
      ],
    });

    const result = await session.send("Run echo hi");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toContain("fast:echo hi");
    expect(offeredTools[0]).not.toContain(TASK_WAIT_TOOL_NAME);
    expect(offeredTools[0]).not.toContain(TASK_CANCEL_TOOL_NAME);
    expect(offeredTools[1]).not.toContain(TASK_WAIT_TOOL_NAME);
    expect(offeredTools[1]).not.toContain(TASK_CANCEL_TOOL_NAME);
  });

  it("slow-path { detach } activates eve__task_wait & eve__task_cancel dynamically, wakes eve__task_wait on completion, and stays sticky", async () => {
    let clock = 10_000;
    const offeredTools: string[][] = [];
    const session = coreTestSession({
      agent: {
        harness: backgroundTasksHarness,
        name: "detach-wait-agent",
        tools: {
          run_cmd: defineResumableTool<{ readonly cmd: string }, { readonly pid: number }>({
            description: "Run a command that may detach.",
            inputSchema: z.object({ cmd: z.string() }),
            resume: (state) => ({ done: `finished pid ${state.pid}` }),
            start: ({ cmd }, ctx) => ({
              detach: {
                receipt: `detached:${cmd}`,
                state: { pid: 77 },
                wait: { wakeAt: ctx.now() + 2_000 },
              },
            }),
          }),
        },
      },
      now: () => clock,
      steps: [
        (opts) => {
          offeredTools.push((opts.tools ?? []).map((t) => t.name));
          return { toolCall: { id: "c-slow", input: { cmd: "make build" }, name: "run_cmd" } };
        },
        (opts) => {
          offeredTools.push((opts.tools ?? []).map((t) => t.name));
          return {
            toolCall: { id: "c-wait", input: { timeoutSeconds: 30 }, name: TASK_WAIT_TOOL_NAME },
          };
        },
        (opts) => {
          offeredTools.push((opts.tools ?? []).map((t) => t.name));
          const userText = opts.prompt
            .filter((m) => m.role === "user")
            .map((m) => JSON.stringify(m.content))
            .join("\n");
          return `waited:${String(toolResultValue(opts, "c-wait") ?? "")}|${userText}`;
        },
        (opts) => {
          offeredTools.push((opts.tools ?? []).map((t) => t.name));
          return "follow-up ok";
        },
      ],
    });

    const parked = await session.send("Run build and wait for it.");
    expect(parked.status).toBe("parked");
    expect(offeredTools[0]).not.toContain(TASK_WAIT_TOOL_NAME);
    expect(offeredTools[1]).toContain(TASK_WAIT_TOOL_NAME);
    expect(offeredTools[1]).toContain(TASK_CANCEL_TOOL_NAME);

    clock += 2_000;
    const woke = await session.wake();
    expect({ status: woke?.status, wakeAt: woke?.wakeAt, out: woke?.settledTurn?.output }).toEqual({
      out: expect.stringContaining("finished pid 77"),
      status: "idle",
      wakeAt: undefined,
    });

    const followUp = await session.send("Anything else?");
    expect(followUp.status).toBe("idle");
    expect(offeredTools[3]).toContain(TASK_WAIT_TOOL_NAME);
    expect(offeredTools[3]).toContain(TASK_CANCEL_TOOL_NAME);
  });

  it("slow-path { detach } survives user steering and eve__task_cancel invokes onCancel(state)", async () => {
    let clock = 20_000;
    const cancelledPids: number[] = [];
    const session = coreTestSession({
      agent: {
        harness: backgroundTasksHarness,
        name: "detach-cancel-agent",
        tools: {
          run_cmd: defineResumableTool<{ readonly cmd: string }, { readonly pid: number }>({
            description: "Run a long command.",
            inputSchema: z.object({ cmd: z.string() }),
            onCancel: (state) => {
              cancelledPids.push(state.pid);
            },
            resume: (state) => ({ done: `done:${state.pid}` }),
            start: ({ cmd }, ctx) => ({
              detach: {
                receipt: `started:${cmd}`,
                state: { pid: 9001 },
                wait: { wakeAt: ctx.now() + 60_000 },
              },
            }),
          }),
        },
      },
      now: () => clock,
      steps: [
        { toolCall: { id: "job-cancel-1", input: { cmd: "sleep 999" }, name: "run_cmd" } },
        "Started in background.",
        {
          toolCall: {
            id: "c-cancel",
            input: { taskId: "job-cancel-1" },
            name: TASK_CANCEL_TOOL_NAME,
          },
        },
        (opts) => `cancelled:${String(toolResultValue(opts, "c-cancel") ?? "")}`,
      ],
    });

    const first = await session.send("Start sleep 999.");
    expect(first.status).toBe("parked");
    expect(first.wakeAt).toBe(80_000);
    expect(first.settledTurn).toBeUndefined();
    expect(cancelledPids).toEqual([]);

    const second = await session.send("Actually cancel that job.");
    expect({
      cancelledPids,
      out: second.settledTurn?.output,
      status: second.status,
      wakeAt: second.wakeAt,
    }).toEqual({
      cancelledPids: [9001],
      out: expect.stringContaining("Stopped job-cancel-1"),
      status: "idle",
      wakeAt: undefined,
    });
  });

  it("propagates batch persistence failures instead of settling the parent durable tool", async () => {
    let failOnce = true;
    const { createMemoryStorage } = await import("#hosts/fenced/storage.js");
    const raw = createMemoryStorage();
    const faultStorage = {
      ...raw,
      async cas(key: string, expectedVersion: string | null, value: string) {
        if (failOnce && key.startsWith("session:") && value.includes("pendingBatch")) {
          failOnce = false;
          throw new Error("transient checkpoint failure");
        }
        return await raw.cas(key, expectedVersion, value);
      },
    };

    const batchTool = defineBatchResumableTool({
      description: "Batch tool with transient checkpoint fault.",
      inputSchema: z.object({}),
      resume: (_state, event) => ({
        done: { ok: event.kind === "tools" && event.outcomes[0]?.ok === true },
      }),
      start: () => ({
        state: null,
        wait: {
          callTools: [{ id: "leaf-1", input: {}, kind: "call", name: "leaf_ok" }],
        },
      }),
    });
    const session = coreTestSession({
      agent: {
        name: "batch-persist-fault",
        tools: {
          batch_fault: batchTool,
          leaf_ok: defineTool({
            description: "Leaf ok.",
            execute: async () => "ok-value",
            inputSchema: z.object({}),
          }),
        },
      },
      steps: [{ toolCall: { id: "c-batch-fault", input: {}, name: "batch_fault" } }, "Recovered."],
      storage: faultStorage,
    });

    await expect(session.send("Run batch.")).rejects.toThrow("transient checkpoint failure");
    const recovered = await session.wake();
    expect(recovered?.settledTurn?.output).toBe("Recovered.");
  });

  it("matches an exact option on a co-open question when an approval is also open in the same batch", async () => {
    let deployed = 0;
    const session = coreTestSession({
      agent: {
        name: "parallel-ask-and-approval",
        tools: {
          ask_day: defineResumableTool({
            description: "Ask which day works.",
            inputSchema: z.object({}),
            onSteer: "cancel",
            resume: (_state, event) =>
              event.kind === "answer"
                ? { done: { answer: event.answer.optionId ?? event.answer.text ?? "" } }
                : { done: { answer: "unavailable" } },
            start: () => ({
              state: null,
              wait: {
                ask: {
                  allowFreeform: true,
                  options: [
                    { description: "Choose Saturday.", id: "Saturday", label: "Saturday" },
                    { description: "Choose Sunday.", id: "Sunday", label: "Sunday" },
                  ],
                  prompt: "Which day works?",
                },
              },
            }),
          }),
          deploy_release: defineTool({
            approval: always(),
            description: "Deploy release.",
            execute: async () => {
              deployed += 1;
              return { deployed: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      steps: [
        {
          toolCalls: [
            { id: "c-ask", input: {}, name: "ask_day" },
            { id: "c-deploy", input: {}, name: "deploy_release" },
          ],
        },
        (options) =>
          `ask=${JSON.stringify(toolResultValue(options, "c-ask"))};deploy=${JSON.stringify(toolResultValue(options, "c-deploy"))}`,
      ],
    });

    const first = await session.send("Ask and deploy.");
    expect(first.status).toBe("parked");
    expect(await session.pending()).toHaveLength(2);

    const afterSaturday = await session.send("Saturday");
    expect(afterSaturday.status).toBe("parked");
    expect(deployed).toBe(0);
    expect((await session.pending()).map((p) => p.request.kind)).toEqual(["approval"]);

    const afterApprove = await session.send("approve");
    expect(afterApprove.status).toBe("idle");
    expect(deployed).toBe(1);
    expect(afterApprove.settledTurn?.output).toBe(
      'ask={"answer":"Saturday"};deploy={"deployed":true}',
    );
  });
});
