import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { CORE_TASK_CANCEL_TOOL_NAME, CORE_TASK_WAIT_TOOL_NAME } from "#embed/bare-core-agent.js";
import { createCoreActorRuntime } from "#embed/core-actor.js";
import type { ChildSessionEvent } from "#embed/core-entry.js";
import { createCoreSession } from "#embed/core-session.js";
import { unchargedChildUsage, type CoreActorRuntime } from "#hosts/fenced/child-sessions.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import {
  parseSessionRecord,
  sessionStorageKey,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

interface Rng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability) => next() < probability,
    int: (min, maxInclusive) => min + Math.floor(next() * (maxInclusive - min + 1)),
    next,
    pick: (items) => items[Math.floor(next() * items.length)]!,
  };
}

interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
}

function addTotals(acc: UsageTotals, u?: Partial<TokenUsage>): void {
  if (!u) return;
  acc.inputTokens += u.inputTokens ?? 0;
  acc.outputTokens += u.outputTokens ?? 0;
}

async function readRecordDirect(
  storage: SessionStorage,
  sessionId: string,
): Promise<SessionRecord | undefined> {
  const entry = await storage.get(sessionStorageKey(sessionId));
  return entry === undefined ? undefined : parseSessionRecord(entry.value);
}

async function readRootBilledAndUncharged(
  storage: SessionStorage,
  actor: CoreActorRuntime,
  rootSessionId: string,
): Promise<{
  readonly billed: UsageTotals;
  readonly uncharged: UsageTotals;
  readonly combined: UsageTotals;
}> {
  const rootRec = await readRecordDirect(storage, rootSessionId);
  const billed: UsageTotals = { inputTokens: 0, outputTokens: 0 };
  if (rootRec?.state) {
    const view = storedProjection(rootRec.state).view;
    addTotals(billed, view.usage.total);
  }
  const unchargedRaw = await actor.externalUsage?.(rootSessionId);
  const uncharged: UsageTotals = {
    inputTokens: unchargedRaw?.inputTokens ?? 0,
    outputTokens: unchargedRaw?.outputTokens ?? 0,
  };
  return {
    billed,
    combined: {
      inputTokens: billed.inputTokens + uncharged.inputTokens,
      outputTokens: billed.outputTokens + uncharged.outputTokens,
    },
    uncharged,
  };
}

async function assertTreeTerminal(
  storage: SessionStorage,
  rootSessionId: string,
  context: string,
): Promise<void> {
  const keys = await storage.list(`session:${rootSessionId}`);
  for (const key of keys) {
    const sid = key.slice("session:".length);
    if (sid !== rootSessionId && !sid.startsWith(`${rootSessionId}::sub::`)) continue;
    const rec = await readRecordDirect(storage, sid);
    if (!rec) continue;
    expect(rec.pendingInputs, `${context} sid=${sid} pendingInputs`).toHaveLength(0);
    const view = storedProjection(rec.state).view;
    if (activeTurnIdOf(storedProjection(rec.state)) !== undefined) {
      const rootRec = await readRecordDirect(storage, rootSessionId);
      const rootView = rootRec ? storedProjection(rootRec.state).view : undefined;
      const calls = rootView
        ? Object.values(rootView.calls).map((c) => ({
            id: c.callId,
            name: c.capability.name,
            out: c.output,
          }))
        : [];
      throw new Error(
        `${context} sid=${sid} activeTurn=${activeTurnIdOf(storedProjection(rec.state))} owner=${String(rec.ownerId)} runnable=${String(rec.hasRunnableWork)} rootCalls=${JSON.stringify(calls)}`,
      );
    }
    expect(openInteractions(view), `${context} sid=${sid} openInteractions`).toHaveLength(0);
  }
}

const DEFAULT_SEEDS = 25;
const SEEDS = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = 20_263_100;
const TREE_BATCH_SIZE = 25;
const treeBatches: readonly { readonly label: string; readonly indices: readonly number[] }[] =
  Array.from({ length: Math.ceil(SEEDS / TREE_BATCH_SIZE) }, (_, b) => {
    const start = b * TREE_BATCH_SIZE;
    const end = Math.min(SEEDS, start + TREE_BATCH_SIZE);
    return {
      indices: Array.from({ length: end - start }, (_, i) => start + i),
      label: `${start}..${end - 1}`,
    };
  });

describe("depth-3 subagent tree DST, usage conservation law, and recursive cancellation", () => {
  it.each(treeBatches)(
    "enforces strict usage conservation and recursive cancellation across seeded depth-3 trees ($label)",
    async ({ indices }) => {
      for (const s of indices) {
        const seed = BASE_SEED + s;
        const rng = mulberry32(seed);
        const storage = createMemoryStorage();
        const rootSessionId = `tree-${seed}`;
        const actual: UsageTotals = { inputTokens: 0, outputTokens: 0 };

        const mode = rng.pick([
          "sync-depth3",
          "bg-wait-depth3",
          "bg-cancel-task",
          "hitl-human-depth3",
          "root-cancel-midflight",
        ] as const);

        const tick = (): { readonly inputTokens: number; readonly outputTokens: number } => {
          const usage = { inputTokens: rng.int(10, 90), outputTokens: rng.int(5, 45) };
          addTotals(actual, usage);
          return usage;
        };

        const grandApproval = mode === "hitl-human-depth3";
        const gateEntered = Promise.withResolvers<void>();
        const gateRelease = Promise.withResolvers<void>();
        const useGate = mode === "root-cancel-midflight";
        let grandchildCalls = 0;
        let childCalls = 0;
        let rootCalls = 0;

        const buildAgent = () => {
          const grandchildAgent = {
            defaultTools: false as const,
            description: "Depth-3 leaf worker.",
            instructions: "Do leaf work.",
            model: createScriptedModel(
              async (opts) => {
                grandchildCalls += 1;
                const prompt = JSON.stringify(opts.prompt);
                if (
                  grandApproval &&
                  !prompt.includes("LEAF-APPROVED") &&
                  !prompt.includes("denied")
                ) {
                  return {
                    toolCall: { id: `gc-tool-${seed}`, input: { op: "deploy" }, name: "leaf_op" },
                    usage: tick(),
                  };
                }
                if (useGate && grandchildCalls === 1) {
                  return {
                    toolCall: { id: `gc-hold-${seed}`, input: {}, name: "hold_tool" },
                    usage: tick(),
                  };
                }
                return { text: `leaf-ok-${seed}`, usage: tick() };
              },
              { chunkDelayInMs: null },
            ).model,
            modelContextWindowTokens: 128_000,
            name: "grandchild",
            tools: {
              hold_tool: defineTool({
                description: "Wait until cancelled.",
                execute: async (_input, ctx) => {
                  gateEntered.resolve();
                  await Promise.race([
                    gateRelease.promise,
                    new Promise<void>((resolve) => {
                      if (ctx.abortSignal.aborted) resolve();
                      else
                        ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true });
                    }),
                  ]);
                  return "held";
                },
                inputSchema: z.object({}),
              }),
              leaf_op: defineTool({
                approval: () => (grandApproval ? "user-approval" : undefined),
                description: "Leaf operation.",
                execute: async ({ op }) => `LEAF-APPROVED:${op}`,
                inputSchema: z.object({ op: z.string() }),
              }),
            },
          };

          const childAgent = {
            defaultTools: false as const,
            description: "Depth-2 middle worker.",
            instructions: "Delegate to grandchild.",
            model: createScriptedModel(
              (opts) => {
                childCalls += 1;
                const prompt = JSON.stringify(opts.prompt);
                if (
                  prompt.includes("leaf-ok") ||
                  prompt.includes("cancelled") ||
                  prompt.includes("failed")
                ) {
                  return { text: `child-done-${seed}`, usage: tick() };
                }
                return {
                  toolCall: {
                    id: `child-call-${seed}-${childCalls}`,
                    input: { prompt: "run leaf" },
                    name: "grandchild",
                  },
                  usage: tick(),
                };
              },
              { chunkDelayInMs: null },
            ).model,
            modelContextWindowTokens: 128_000,
            name: "child",
            subagents: { grandchild: grandchildAgent },
          };

          return {
            defaultTools: false as const,
            instructions: "Delegate to child.",
            model: createScriptedModel(
              (opts) => {
                rootCalls += 1;
                const prompt = JSON.stringify(opts.prompt);
                if (mode === "bg-wait-depth3") {
                  if (rootCalls === 1) {
                    return {
                      toolCall: {
                        id: `root-bg-${seed}`,
                        input: { background: true, prompt: "run depth3 bg" },
                        name: "child",
                      },
                      usage: tick(),
                    };
                  }
                  if (rootCalls === 2) {
                    return {
                      toolCall: {
                        id: `root-wait-${seed}`,
                        input: { timeoutSeconds: 60 },
                        name: CORE_TASK_WAIT_TOOL_NAME,
                      },
                      usage: tick(),
                    };
                  }
                  return { text: `root-done-${seed}`, usage: tick() };
                }
                if (mode === "bg-cancel-task") {
                  if (rootCalls === 1) {
                    return {
                      toolCall: {
                        id: `root-bgc-${seed}`,
                        input: { background: true, prompt: "run bg cancel" },
                        name: "child",
                      },
                      usage: tick(),
                    };
                  }
                  if (rootCalls === 2) {
                    return {
                      toolCall: {
                        id: `root-cancel-${seed}`,
                        input: { taskId: `root-bgc-${seed}` },
                        name: CORE_TASK_CANCEL_TOOL_NAME,
                      },
                      usage: tick(),
                    };
                  }
                  return { text: `root-cancelled-task-${seed}`, usage: tick() };
                }
                if (
                  prompt.includes("child-done") ||
                  prompt.includes("cancelled") ||
                  prompt.includes("failed")
                ) {
                  return { text: `root-done-${seed}`, usage: tick() };
                }
                return {
                  toolCall: {
                    id: `root-sync-${seed}-${rootCalls}`,
                    input: { prompt: "run depth3 sync" },
                    name: "child",
                  },
                  usage: tick(),
                };
              },
              { chunkDelayInMs: null },
            ).model,
            modelContextWindowTokens: 128_000,
            name: `root-${seed}`,
            subagents: { child: childAgent },
          };
        };

        let clock = 10_000;
        const openSession = () =>
          createCoreSession({
            agent: buildAgent(),
            capabilities: { requestInput: true },
            leaseMs: 10_000,
            now: () => clock,
            sessionId: rootSessionId,
            storage,
          });
        const inspectUsage = () =>
          readRootBilledAndUncharged(
            storage,
            createCoreActorRuntime(buildAgent(), {
              capabilities: { requestInput: true },
              now: () => clock,
              ownerId: `inspector-${seed}`,
              storage,
            }),
            rootSessionId,
          );

        let session = openSession();

        if (mode === "root-cancel-midflight") {
          const sendPromise = session.send("start depth-3");
          await gateEntered.promise;
          await session.cancel();
          gateRelease.resolve();
          await sendPromise;
          if (rng.bool(0.5)) {
            clock += 1_000;
            session = openSession();
            await session.wake();
          }
          await assertTreeTerminal(storage, rootSessionId, `seed=${seed} mode=${mode}`);
        } else if (mode === "hitl-human-depth3") {
          const parked = await session.send("start depth-3 approval");
          expect(parked.openInteractionIds.length).toBeGreaterThan(0);

          const midUsage = await inspectUsage();
          expect(
            midUsage.combined,
            `mid-flight conservation failed seed=${seed} mode=${mode}`,
          ).toEqual(actual);

          clock += 1_000;
          session = openSession();
          const decision = rng.pick(["approve", "deny"] as const);
          const answered = await session.answer(parked.openInteractionIds[0]!, {
            optionId: decision,
          });
          expect(answered.settledTurn?.output).toBe(`root-done-${seed}`);
          await assertTreeTerminal(storage, rootSessionId, `seed=${seed} mode=${mode}`);
        } else {
          const res = await session.send("go");
          expect(res.settledTurn).toBeDefined();
          if (rng.bool(0.5)) {
            clock += 1_000;
            session = openSession();
            await session.wake();
          }
          await assertTreeTerminal(storage, rootSessionId, `seed=${seed} mode=${mode}`);
        }

        const finalUsage = await inspectUsage();
        expect(
          finalUsage.combined,
          `final usage conservation failed seed=${seed} mode=${mode}: actual=${JSON.stringify(actual)} billed=${JSON.stringify(finalUsage.billed)} uncharged=${JSON.stringify(finalUsage.uncharged)}`,
        ).toEqual(actual);
      }
    },
  );

  it("enforces usage conservation across multi-child background fan-out, owner restarts, and mixed wait/cancel", async () => {
    const runs = Math.min(SEEDS, 20);
    for (let s = 0; s < runs; s += 1) {
      const seed = BASE_SEED + 10_000 + s;
      const rng = mulberry32(seed);
      const storage = createMemoryStorage();
      const rootSessionId = `fanout-tree-${seed}`;
      const actual: UsageTotals = { inputTokens: 0, outputTokens: 0 };

      const tick = () => {
        const u = { inputTokens: rng.int(12, 60), outputTokens: rng.int(6, 30) };
        addTotals(actual, u);
        return u;
      };

      const cancelSecond = s % 2 === 0;
      const approveFirst = rng.bool(0.6);

      const leafWorker = (label: string, needsApproval: boolean) => ({
        defaultTools: false as const,
        description: `Leaf worker ${label}.`,
        instructions: "Execute leaf op.",
        model: createScriptedModel(
          (opts) => {
            const prompt = JSON.stringify(opts.prompt);
            if (needsApproval && !prompt.includes("LEAF-OK") && !prompt.includes("denied")) {
              return {
                toolCall: { id: `leaf-${label}-${seed}`, input: {}, name: "guarded" },
                usage: tick(),
              };
            }
            return { text: `leaf-${label}-done-${seed}`, usage: tick() };
          },
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        name: label,
        tools: {
          guarded: defineTool({
            approval: () => (needsApproval ? "user-approval" : undefined),
            description: "Guarded op.",
            execute: async () => "LEAF-OK",
            inputSchema: z.object({}),
          }),
        },
      });

      let rootStep = 0;
      const buildRootAgent = () => ({
        defaultTools: false as const,
        instructions: "Spawn two workers.",
        model: createScriptedModel(
          () => {
            rootStep += 1;
            if (rootStep === 1) {
              return {
                toolCalls: [
                  {
                    id: `task-a-${seed}`,
                    input: { background: true, prompt: "run A" },
                    name: "worker_a",
                  },
                  {
                    id: `task-b-${seed}`,
                    input: { background: true, prompt: "run B" },
                    name: "worker_b",
                  },
                ],
                usage: tick(),
              };
            }
            if (rootStep === 2 && cancelSecond) {
              return {
                toolCall: {
                  id: `cancel-b-${seed}`,
                  input: { taskId: `task-b-${seed}` },
                  name: CORE_TASK_CANCEL_TOOL_NAME,
                },
                usage: tick(),
              };
            }
            if (rootStep === 2 || (rootStep === 3 && cancelSecond)) {
              return {
                toolCall: {
                  id: `wait-all-${seed}`,
                  input: { timeoutSeconds: 60 },
                  name: CORE_TASK_WAIT_TOOL_NAME,
                },
                usage: tick(),
              };
            }
            return { text: `fanout-done-${seed}`, usage: tick() };
          },
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        name: `fanout-root-${seed}`,
        subagents: {
          worker_a: leafWorker("worker_a", true),
          worker_b: leafWorker("worker_b", false),
        },
      });

      let clock = 20_000;
      const openSession = () =>
        createCoreSession({
          agent: buildRootAgent(),
          capabilities: { requestInput: true },
          leaseMs: 10_000,
          now: () => clock,
          sessionId: rootSessionId,
          storage,
        });

      let session = openSession();
      let res = await session.send("fan out");
      let guard = 0;
      while (res.openInteractionIds.length > 0 && guard < 6) {
        guard += 1;
        clock += 1_000;
        session = openSession();
        res = await session.answer(res.openInteractionIds[0]!, {
          optionId: approveFirst ? "approve" : "deny",
        });
      }
      expect(res.settledTurn?.output).toBe(`fanout-done-${seed}`);

      const inspector = createCoreActorRuntime(buildRootAgent(), {
        capabilities: { requestInput: true },
        now: () => clock,
        ownerId: `inspector-${seed}`,
        storage,
      });
      await assertTreeTerminal(storage, rootSessionId, `fanout seed=${seed}`);
      const usage = await readRootBilledAndUncharged(storage, inspector, rootSessionId);
      expect(
        usage.combined,
        `fanout conservation failed seed=${seed} cancelSecond=${cancelSecond}: actual=${JSON.stringify(actual)} billed=${JSON.stringify(usage.billed)} uncharged=${JSON.stringify(usage.uncharged)}`,
      ).toEqual(actual);
    }
  });

  it("conserves tokens across pure-harness ctx.sessions open/send/wait/approve/deny/cancel/close", async () => {
    for (let i = 0; i < 6; i += 1) {
      const seed = 95_000 + i;
      const rng = mulberry32(seed);
      const storage = createMemoryStorage();
      const rootSessionId = `ctx-tree-${seed}`;
      const doCancel = i % 3 === 0;
      const approveChild = i % 2 === 0;
      const actual = { inputTokens: 0, outputTokens: 0 };
      const tick = () => {
        const u = { inputTokens: rng.int(10, 40), outputTokens: rng.int(5, 20) };
        actual.inputTokens += u.inputTokens;
        actual.outputTokens += u.outputTokens;
        return u;
      };

      const leafWorker = {
        defaultTools: false as const,
        description: "Worker using approval-gated tool.",
        model: createScriptedModel(
          (_opts, n) =>
            n === 1
              ? {
                  toolCall: { id: `gated-${seed}`, input: {}, name: "gated_action" },
                  usage: tick(),
                }
              : { text: `worker-settled-${seed}`, usage: tick() },
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        tools: {
          gated_action: defineTool({
            approval: () => "user-approval",
            description: "Requires approval.",
            execute: async () => "approved-result",
            inputSchema: z.object({}),
          }),
        },
      };
      const customHarness = defineHarness({
        tools: {
          child_approve: defineTool({
            description: "Approve or deny child.",
            execute: async ({ approve, interactionId, name }, ctx) => {
              if (approve) await ctx.sessions!.approve(name, interactionId);
              else await ctx.sessions!.deny(name, interactionId, "nope");
              return { handled: true };
            },
            inputSchema: z.object({
              approve: z.boolean(),
              interactionId: z.string(),
              name: z.string(),
            }),
          }),
          child_cancel: defineTool({
            description: "Cancel child.",
            execute: async ({ name }, ctx) => {
              await ctx.sessions!.cancel(name);
              return { cancelled: name };
            },
            inputSchema: z.object({ name: z.string() }),
          }),
          child_close: defineTool({
            description: "Close child.",
            execute: async ({ name }, ctx) => {
              await ctx.sessions!.close(name);
              return { closed: name };
            },
            inputSchema: z.object({ name: z.string() }),
          }),
          child_send: defineTool({
            description: "Open and send to named child.",
            execute: async ({ message, name }, ctx) => {
              await ctx.sessions!.open(name, {
                agent: leafWorker,
                onSettle: "deliver",
                relayApprovals: "parent",
              });
              await ctx.sessions!.send(name, message);
              return { sent: name };
            },
            inputSchema: z.object({ message: z.string(), name: z.string() }),
          }),
          child_wait: defineResumableTool<
            { readonly names: readonly string[] },
            { readonly names: readonly string[] },
            readonly ChildSessionEvent[]
          >({
            description: "Wait for named child.",
            inputSchema: z.object({ names: z.array(z.string()) }),
            resume: (_state, event) => ({
              done: event.kind === "child" ? event.childEvents : [],
            }),
            start: async ({ names }, ctx) => {
              const ready = await ctx.sessions!.ready(names);
              if (ready.length > 0) return { done: ready };
              return { state: { names }, wait: { child: names } };
            },
          }),
        },
      });

      let step = 0;
      const rootModel = createScriptedModel(
        (opts) => {
          step += 1;
          const prompt = JSON.stringify(opts.prompt);
          if (step === 1) {
            return {
              toolCall: {
                id: `cs-${seed}`,
                input: { message: "need-approval", name: "worker" },
                name: "child_send",
              },
              usage: tick(),
            };
          }
          if (step === 2) {
            return {
              toolCall: {
                id: `cw1-${seed}`,
                input: { names: ["worker"] },
                name: "child_wait",
              },
              usage: tick(),
            };
          }
          if (step === 3) {
            if (doCancel) {
              return {
                toolCall: {
                  id: `cc-${seed}`,
                  input: { name: "worker" },
                  name: "child_cancel",
                },
                usage: tick(),
              };
            }
            const m = /"interactionId":"([^"]+)"/.exec(prompt);
            if (!m) throw new Error(`Missing approval interactionId in prompt: ${prompt}`);
            return {
              toolCall: {
                id: `ca-${seed}`,
                input: { approve: approveChild, interactionId: m[1]!, name: "worker" },
                name: "child_approve",
              },
              usage: tick(),
            };
          }
          if (step === 4 && !doCancel) {
            return {
              toolCall: {
                id: `cw2-${seed}`,
                input: { names: ["worker"] },
                name: "child_wait",
              },
              usage: tick(),
            };
          }
          if ((step === 5 && !doCancel) || (step === 4 && doCancel)) {
            return {
              toolCall: {
                id: `ccl-${seed}`,
                input: { name: "worker" },
                name: "child_close",
              },
              usage: tick(),
            };
          }
          return { text: `ctx-done-${seed}`, usage: tick() };
        },
        { chunkDelayInMs: null },
      ).model;

      const session = createCoreSession({
        agent: {
          defaultTools: false,
          harness: customHarness,
          instructions: "Orchestrate worker.",
          model: rootModel,
          modelContextWindowTokens: 128_000,
          name: "ctx-root",
        },
        sessionId: rootSessionId,
        storage,
      });

      const res = await session.send("orchestrate");
      expect(res.settledTurn?.output).toBe(`ctx-done-${seed}`);

      const rootRec = await storage.get(sessionStorageKey(rootSessionId));
      const billed = storedProjection(parseSessionRecord(rootRec!.value).state).view.usage.total;
      const uncharged = await unchargedChildUsage(storage, undefined, rootSessionId);
      const combined = {
        inputTokens: billed.inputTokens + (uncharged?.inputTokens ?? 0),
        outputTokens: billed.outputTokens + (uncharged?.outputTokens ?? 0),
      };
      expect(
        combined,
        `ctx.sessions conservation failed seed=${seed} doCancel=${doCancel}`,
      ).toEqual(actual);
    }
  });
});
