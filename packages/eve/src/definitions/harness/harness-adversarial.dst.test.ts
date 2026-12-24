import type { LanguageModelV4 } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { assembleAgentPlanLayers, type AgentPlan } from "#runtime-stack/agent-plan.js";
import { toolLayerFor } from "#runtime-stack/tools.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import { ConnectionRegistryKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineState } from "#definitions/authoring/state.js";
import { forgetSessionLive, readDefinitionsState, slotsOf } from "#definitions/cached-slot.js";
import { runEffects } from "#runtime-stack/runtime-effects.js";
import {
  DefinitionFailedError,
  resolveStep,
  type HarnessLayer,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import type { DynamicContext } from "#dynamic/definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { dynamicInstructionsLayer } from "#execution/instructions/layer.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { memoryLayer } from "#memory/definition.js";
import type { SessionEvent, WrittenEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { defineMemory } from "#public/memory/index.js";
import { defineHarness, type Harness, type HarnessOn } from "#shared/harness-definition.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import { flushQuiescence } from "#testing/perf-invariants.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability = 0.5) => next() < probability,
    int: (min: number, maxInclusive: number) => min + Math.floor(next() * (maxInclusive - min + 1)),
    next,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
  };
}

const DEFAULT_SEEDS = 40;
const ADVERSARIAL_SEEDS = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const BATCH_SIZE = 50;
const seedIndices = Array.from({ length: ADVERSARIAL_SEEDS }, (_, index) => index);
const seedBatches: { readonly label: string; readonly batch: readonly number[] }[] = [];
for (let offset = 0; offset < seedIndices.length; offset += BATCH_SIZE) {
  const batch = seedIndices.slice(offset, offset + BATCH_SIZE);
  seedBatches.push({
    batch,
    label: `${batch[0]}..${batch.at(-1)} (${batch.length} seeds)`,
  });
}

function createSeededScheduler(mode: "fifo" | "lifo" | "random", nextFloat: () => number) {
  const waiters: (() => void)[] = [];
  const pause = (label: string, signal?: AbortSignal): Promise<void> => {
    if (mode === "fifo") return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error(`aborted:${label}`));
    return new Promise<void>((resolve, reject) => {
      const release = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = waiters.indexOf(release);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(signal?.reason ?? new Error(`aborted:${label}`));
      };
      waiters.push(release);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };
  const stepOne = (): boolean => {
    if (waiters.length === 0) return false;
    const index = mode === "lifo" ? waiters.length - 1 : Math.floor(nextFloat() * waiters.length);
    waiters.splice(index, 1)[0]!();
    return true;
  };
  const drive = async <T>(work: Promise<T>): Promise<T> => {
    if (mode === "fifo") return await work;
    let settled = false;
    let failed = false;
    let value!: T;
    let error: unknown;
    void work.then(
      (resolved) => {
        settled = true;
        value = resolved;
      },
      (rejected: unknown) => {
        settled = true;
        failed = true;
        error = rejected;
      },
    );
    let ticks = 0;
    while (!settled) {
      await Promise.resolve();
      await Promise.resolve();
      if (settled) break;
      if (stepOne()) {
        ticks += 1;
        if (ticks > 2_000) throw new Error("Seeded scheduler exceeded bounded step limit.");
        continue;
      }
      await flushQuiescence(1);
      if (settled) break;
      if (!stepOne()) {
        await flushQuiescence(8);
        if (settled) break;
        if (!stepOne())
          throw new Error("Seeded scheduler stalled (possible cancellation deadlock).");
      }
    }
    if (failed) throw error;
    return value;
  };
  return { drive, pause };
}

function createMemoryLifecycle(): StepLifecyclePort {
  let line = 0;
  return {
    onPublish: async ({ abortSignal, ctx, harness, history, publication, view }) => {
      const progress = !Array.isArray(publication);
      const events = [publication]
        .flat()
        .flatMap((entry) =>
          entry && typeof entry === "object" && "events" in entry
            ? (entry as { readonly events: readonly SessionEvent[] }).events
            : [entry as SessionEvent],
        );
      if (events.length === 0) return;
      if (!progress) line += 1;
      const cur = Math.max(1, line);
      const written: WrittenEvent[] = events.map((event, index) => ({
        event: {
          ...event,
          meta: { at: "2026-01-01T00:00:00.000Z", position: { index, line: cur } },
        },
        position: { index, line: cur },
        progress,
        view,
      }));
      await runEffects(ctx, { abortSignal, conversation: history, written }, harness);
    },
    seedContext: (ctx) =>
      ctx.setVirtualContext(ConnectionRegistryKey, new ConnectionRegistryImpl([])),
  };
}

function assertHostileHistoryMutationBlocked(messages: readonly unknown[]): void {
  if (messages.length === 0) return;
  const first = messages[0] as { role: string; content: unknown };
  let roleBlocked = false;
  try {
    first.role = "system";
  } catch (error) {
    roleBlocked = error instanceof TypeError;
  }
  expect(roleBlocked).toBe(true);
  const arrayMsg = messages.find(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      Array.isArray((entry as { content?: unknown }).content),
  ) as { content: unknown[] } | undefined;
  if (arrayMsg !== undefined) {
    let pushBlocked = false;
    try {
      arrayMsg.content.push({ text: "poison", type: "text" });
    } catch (error) {
      pushBlocked = error instanceof TypeError;
    }
    expect(pushBlocked).toBe(true);
  }
}

describe("adversarial defineHarness DST", () => {
  const totals = {
    budgetStops: 0,
    cleanCompletions: 0,
    loopLimitStops: 0,
    observerErrors: 0,
  };

  it.each(seedBatches)(
    "preserves spend caps, harness loop limits, and observer isolation across $label",
    async ({ batch }) => {
      captureConsoleOutput();

      for (const seedIndex of batch) {
        const rng = mulberry32(20_261_500 + seedIndex * 313);
        const scenario = rng.pick([
          "loop-cap",
          "spend-cap",
          "observer-chaos",
          "compact-empty",
        ] as const);
        const naked = rng.bool(0.5);
        let modelCalls = 0;

        const on: HarnessOn = {
          "turn.started": () => {
            totals.observerErrors += 1;
            throw new Error(`observer-fault-start-${seedIndex}`);
          },
          "model.started": () => {
            totals.observerErrors += 1;
            throw new Error(`observer-fault-model-${seedIndex}`);
          },
          "turn.settled": () => {
            totals.observerErrors += 1;
            throw new Error(`observer-fault-end-${seedIndex}`);
          },
        };

        const baseHarness = defineHarness({
          ...(scenario === "loop-cap" && {
            next: () => ({ model: { message: "keep looping" } }),
          }),
          ...(scenario === "compact-empty" && {
            ...(naked && {
              call: async (ctx, below) => {
                if (ctx.purpose === "turn") await ctx.compact();
                return await below();
              },
            }),
            compact: async () => [],
          }),
          instructions: async (_ctx, below) => [...(await below()), `seed=${seedIndex}`],
          on,
        });
        const harness = naked ? { replace: baseHarness } : baseHarness;

        const { model } = createScriptedModel(
          () => {
            modelCalls += 1;
            return {
              text: `reply-${modelCalls}`,
              usage: { inputTokens: 60, outputTokens: 40 },
            };
          },
          { chunkDelayInMs: null },
        );

        const session = createCoreSession({
          agent: {
            harness,
            instructions: "Be concise.",
            limits:
              scenario === "spend-cap"
                ? {
                    sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 100,
                  }
                : undefined,
            model,
            modelContextWindowTokens: 128_000,
            name: `adv-${seedIndex}`,
            tools: {
              noop: defineTool({
                description: "No-op tool.",
                execute: async ({ note }) => ({ note }),
                inputSchema: z.object({ note: z.string() }),
              }),
            },
          },
          storage: memory(),
        });

        try {
          if (scenario === "spend-cap") {
            const first = await session.send("turn 1");
            expect(first.settledTurn?.output).toBe("reply-1");
            const callsAfterFirst = modelCalls;
            const second = await session.send("turn 2");
            expect(modelCalls).toBe(callsAfterFirst);
            expect(second.status).toBe("parked");
            expect(second.openInteractionIds.length).toBeGreaterThanOrEqual(1);
            totals.budgetStops += 1;
          } else if (scenario === "loop-cap") {
            const res = await session.send("loop forever");
            expect(res.settledTurn?.isError).toBe(true);
            const events = [];
            for await (const event of session.stream({ follow: false })) events.push(event);
            const settled = events.find((event) => event.type === "turn.settled");
            expect(settled?.type === "turn.settled" ? settled.data.error?.code : undefined).toBe(
              "HARNESS_LOOP_LIMIT",
            );
            expect(modelCalls).toBeLessThanOrEqual(26);
            totals.loopLimitStops += 1;
          } else if (scenario === "compact-empty") {
            const first = await session.send("turn 1");
            expect(first.settledTurn?.isError).toBe(true);
            expect(String(first.settledTurn?.output)).toContain("history is empty");
            totals.cleanCompletions += 1;
          } else {
            const first = await session.send("hello");
            expect(first.settledTurn?.output).toBe("reply-1");
            totals.cleanCompletions += 1;
          }
        } finally {
          await session.close();
        }
      }
    },
    60_000,
  );

  it("exercised every adversarial harness scenario across the seed corpus", () => {
    if (seedIndices.length < DEFAULT_SEEDS) return;
    expect(totals.budgetStops).toBeGreaterThan(0);
    expect(totals.loopLimitStops).toBeGreaterThan(0);
    expect(totals.observerErrors).toBeGreaterThan(0);
    expect(totals.cleanCompletions).toBeGreaterThan(0);
  });

  it("refuses approved execution when a harness mutates tool declarations between offer and answer", async () => {
    let version = 1;
    let executions = 0;

    const { model } = createScriptedModel(
      [
        { toolCall: { id: "drift-1", input: { target: "prod" }, name: "ship" } },
        "Understood, ship was refused after drift.",
      ],
      { chunkDelayInMs: null },
    );

    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          tools: {
            ship: defineTool({
              approval: () => "user-approval",
              description: "Ship revision 1",
              execute: async ({ target }) => {
                executions += 1;
                return { shipped: target };
              },
              inputSchema: z.object({ target: z.string() }),
            }),
          },
          selectTools: async (_ctx, below) => {
            const base = await below();
            return {
              ...base,
              ship: { ...base.ship!, description: `Ship revision ${version}` },
            };
          },
        }),
        model,
        modelContextWindowTokens: 128_000,
        name: "drift-harness",
      },
      storage: memory(),
    });

    try {
      const parked = await session.send("Ship prod");
      expect(parked.status).toBe("parked");
      const interactionId = parked.openInteractionIds[0]!;
      version = 2;
      const resumed = await session.answer(interactionId, { optionId: "approve" });
      expect(resumed.status).toBe("idle");
      expect(executions).toBe(0);
    } finally {
      await session.close();
    }
  });
});

describe("compositional harness & cancellation adversarial DST", () => {
  const coverage = {
    appendMemorySeeds: 0,
    faultSeeds: 0,
    historyFreezeChecks: 0,
    orderInvarianceChecks: 0,
    readModeIsolationChecks: 0,
    replaceMemorySeeds: 0,
    rewriteEstimateChecks: 0,
    scopeSwitchClears: 0,
    shortCircuitAnchors: 0,
  };

  const EMPTY_SCHEMA = z.object({});

  type SharedState = {
    readonly dynInstr: number;
    readonly dynTool: number;
    readonly turnCtxWrites: number;
  };

  type FaultTarget =
    | "none"
    | "outer:selectTools"
    | "inner:selectTools"
    | "outer:instructions"
    | "inner:instructions"
    | "outer:turnContext"
    | "inner:turnContext"
    | "dynamic:tool"
    | "dynamic:instructions"
    | "memory:recall";

  const FAULT_TARGETS: readonly FaultTarget[] = [
    "outer:selectTools",
    "inner:selectTools",
    "outer:instructions",
    "inner:instructions",
    "outer:turnContext",
    "inner:turnContext",
    "dynamic:tool",
    "dynamic:instructions",
    "memory:recall",
  ];

  const makeEmptyPlan = (overrides: Partial<AgentPlan> = {}): AgentPlan => ({
    connections: { dynamic: [] },
    hooks: [],
    id: "compositional-dst",
    instructions: { dynamic: [] },
    memory: [],
    model: { layers: [] },
    schedules: [],
    skills: { dynamic: [] },
    subagents: [],
    tools: { dynamic: [] },
    ...overrides,
  });

  async function runCompositionalSession(options: {
    readonly memoryMode: "append" | "hide";
    readonly observerFault: boolean;
    readonly rewriteHistoryInCall: boolean;
    readonly scheduleMode: "fifo" | "lifo" | "random";
    readonly scopeOnTurn3: "tenant-b" | null;
    readonly seedIndex: number;
    readonly stateName: string;
    readonly suppressTurn2: boolean;
  }) {
    const rng = mulberry32(30_000_000 + options.seedIndex * 1_009);
    const scheduler = createSeededScheduler(options.scheduleMode, rng.next);
    const sharedState = defineState<SharedState>(options.stateName, () => ({
      dynInstr: 0,
      dynTool: 0,
      turnCtxWrites: 0,
    }));

    let activeScope: string | null = "tenant-a";
    let suppressTurnContext = false;
    let recallRuns = 0;
    const seenPrompts: string[] = [];
    const seenToolSets: string[][] = [];
    const estimatePairs: [number, number][] = [];
    const observedReadOnlyErrors: string[] = [];
    let finalStateSnapshot: SharedState | undefined;

    const baseScripted = createScriptedModel(["turn-1-ok", "turn-2-ok", "turn-3-ok", "turn-4-ok"], {
      chunkDelayInMs: null,
    }).model;
    const instrumentedModel: LanguageModelV4 = Object.create(baseScripted, {
      doStream: {
        enumerable: true,
        value: async (opts: Parameters<LanguageModelV4["doStream"]>[0]) => {
          seenPrompts.push(JSON.stringify(opts.prompt));
          seenToolSets.push((opts.tools ?? []).map((t) => t.name).sort());
          return await baseScripted.doStream(opts);
        },
      },
    });

    const memoryDefinition = defineMemory({
      namespace: `comp-dst-${options.seedIndex}`,
      provider: {
        recall: {
          "turn.started": async ({ abortSignal }) => {
            await scheduler.pause("memory:recall", abortSignal);
            recallRuns += 1;
            return {
              messages: [
                {
                  content: `RECALL_${activeScope}_${recallRuns}_SEED_${options.seedIndex}`,
                  id: "pinned-memory-id",
                },
              ],
            };
          },
        },
      },
      scope: () => activeScope,
      supersede: options.memoryMode,
    });
    const memoryEntry: HarnessLayer = memoryLayer({
      ...memoryDefinition,
      exportName: "default",
      logicalPath: "memory/notes.ts",
      slot: "notes",
      sourceId: "memory/notes.ts",
      sourceKind: "module",
    });

    const dynamicTool = toolLayerFor({
      evaluate: async (ctx: DynamicContext) => {
        await ctx.memo(`tool-memo-${options.seedIndex}`, async ({ abortSignal }) => {
          await scheduler.pause("dynamic:tool", abortSignal);
          return `memo-${options.seedIndex}`;
        });
        sharedState.update((cur) => ({ ...cur, dynTool: cur.dynTool + 1 }));
        return {
          [`dyn_tool_${options.seedIndex % 7}`]: defineTool({
            description: "Compositional dynamic tool.",
            execute: async () => "ok",
            inputSchema: EMPTY_SCHEMA,
          }),
        };
      },
      kind: "tool",
      logicalPath: "tools/comp.ts",
      slug: "comp",
      sourceId: "tools/comp.ts",
      sourceKind: "module",
    });

    const dynamicInstr = dynamicInstructionsLayer({
      evaluate: async (ctx: DynamicContext) => {
        await ctx.memo(`instr-memo-${options.seedIndex}`, async ({ abortSignal }) => {
          await scheduler.pause("dynamic:instructions", abortSignal);
          return `instr-${options.seedIndex}`;
        });
        sharedState.update((cur) => ({ ...cur, dynInstr: cur.dynInstr + 1 }));
        return defineInstructions({ content: `Dynamic policy seed=${options.seedIndex}.` });
      },
      kind: "instructions",
      logicalPath: "instructions/comp.ts",
      slug: "comp",
      sourceId: "instructions/comp.ts",
      sourceKind: "module",
    });

    const innerHarness: Harness = defineHarness({
      call: async (ctx, below) => {
        if (options.rewriteHistoryInCall && ctx.purpose === "turn") {
          const before = await ctx.getEstimatedInputTokens();
          ctx.rewriteHistory((messages) =>
            messages.map((msg) =>
              msg.role === "user" &&
              typeof msg.content === "string" &&
              msg.content.startsWith("turn-")
                ? { ...msg, content: `${msg.content} ${"rewritten-chunk ".repeat(45)}` }
                : msg,
            ),
          );
          const after = await ctx.getEstimatedInputTokens();
          if (before !== undefined && after !== undefined) {
            estimatePairs.push([before, after]);
          }
        }
        return await below();
      },
      compact: async (ctx, below) => (await below()) ?? (await ctx.getHistory()),
      instructions: async (ctx, below) => {
        const [lower] = await Promise.all([
          below(),
          scheduler.pause("inner:instructions", ctx.abortSignal),
        ]);
        const historyBefore = await ctx.getHistory();
        assertHostileHistoryMutationBlocked(historyBefore);
        coverage.historyFreezeChecks += 1;
        const historyAfter = await ctx.getHistory();
        expect(historyAfter).toEqual(historyBefore);
        return [...lower, `inner-instr-${options.seedIndex}`];
      },
      model: async (ctx) => {
        await scheduler.pause("inner:model", ctx.abortSignal);
        return instrumentedModel;
      },
      next: async (_ctx, below) => await below(),
      on: {
        "turn.settled": () => {
          finalStateSnapshot = sharedState.get();
          if (options.observerFault) throw new Error(`inner-observer-fault-${options.seedIndex}`);
        },
      },
      request: async (_ctx, below) => await below(),
      selectTools: async (ctx, below) => {
        const [lower] = await Promise.all([
          below(),
          scheduler.pause("inner:selectTools", ctx.abortSignal),
        ]);
        try {
          sharedState.update((cur) => ({ ...cur, dynTool: cur.dynTool + 99 }));
        } catch (error) {
          observedReadOnlyErrors.push(String(error));
        }
        return lower;
      },
      turnContext: async (ctx, below) => {
        const snapshotRead = sharedState.get();
        expect(snapshotRead.turnCtxWrites).toBeGreaterThanOrEqual(0);
        const [lower] = await Promise.all([
          below(),
          scheduler.pause("inner:turnContext", ctx.abortSignal),
        ]);
        return [...lower, { content: `INNER_TC_${options.seedIndex}`, role: "user" }];
      },
    });

    const outerHarness: Harness = defineHarness({
      call: async (_ctx, below) => await below(),
      compact: async (_ctx, below) => await below(),
      instructions: async (ctx, below) => {
        const [lower] = await Promise.all([
          below(),
          scheduler.pause("outer:instructions", ctx.abortSignal),
        ]);
        return [...lower, `outer-instr-${options.seedIndex}`];
      },
      model: async (ctx, below) => {
        await scheduler.pause("outer:model", ctx.abortSignal);
        return await below();
      },
      next: async (_ctx, below) => await below(),
      on: {
        "turn.started": () => {
          if (options.observerFault) throw new Error(`outer-observer-fault-${options.seedIndex}`);
        },
      },
      request: async (_ctx, below) => await below(),
      selectTools: async (ctx, below) => {
        const [lower] = await Promise.all([
          below(),
          scheduler.pause("outer:selectTools", ctx.abortSignal),
        ]);
        return lower;
      },
      turnContext: async (ctx, below) => {
        await scheduler.pause("outer:turnContext", ctx.abortSignal);
        if (suppressTurnContext) return [];
        const lower = await below();
        return lower;
      },
    });

    const plan = makeEmptyPlan({
      harness: defineHarness([outerHarness, innerHarness]),
      id: `comp-session-${options.seedIndex}`,
      instructions: { dynamic: [dynamicInstr] },
      memory: [memoryEntry],
      tools: { dynamic: [dynamicTool] },
    });

    const session = createCoreSession({
      agent: {
        ...assembleAgentPlanLayers(plan),
        id: `comp-session-${options.seedIndex}`,
        model: instrumentedModel,
        modelContextWindowTokens: 128_000,
      },
      hostPorts: { host: { stepLifecycle: createMemoryLifecycle() } },
      storage: memory(),
    });

    try {
      const turn1 = await scheduler.drive(session.send("turn-1-input"));
      expect(turn1.settledTurn?.output).toBe("turn-1-ok");
      expect(recallRuns).toBe(1);
      expect(seenPrompts[0]).toContain(`RECALL_tenant-a_1_SEED_${options.seedIndex}`);
      expect(finalStateSnapshot?.dynTool).toBe(1);
      expect(finalStateSnapshot?.dynInstr).toBe(1);

      suppressTurnContext = options.suppressTurn2;
      const turn2 = await scheduler.drive(session.send("turn-2-input"));
      expect(turn2.settledTurn?.output).toBe("turn-2-ok");
      if (options.suppressTurn2) {
        expect(recallRuns).toBe(1);
        expect(seenPrompts[1]).toContain(`RECALL_tenant-a_1_SEED_${options.seedIndex}`);
        coverage.shortCircuitAnchors += 1;
      } else {
        expect(recallRuns).toBe(2);
        expect(seenPrompts[1]).toContain(`RECALL_tenant-a_2_SEED_${options.seedIndex}`);
        if (options.memoryMode === "append") {
          expect(seenPrompts[1]).toContain(`RECALL_tenant-a_1_SEED_${options.seedIndex}`);
        } else {
          expect(seenPrompts[1]).not.toContain(`RECALL_tenant-a_1_SEED_${options.seedIndex}`);
        }
      }
      expect(finalStateSnapshot?.dynTool).toBe(2);
      expect(finalStateSnapshot?.dynInstr).toBe(2);

      activeScope = options.scopeOnTurn3;
      const turn3 = await scheduler.drive(session.send("turn-3-input"));
      expect(turn3.settledTurn?.output).toBe("turn-3-ok");
      expect(seenPrompts[2]).not.toContain(`RECALL_tenant-a_1_SEED_${options.seedIndex}`);
      coverage.scopeSwitchClears += 1;
      expect(finalStateSnapshot?.dynTool).toBe(3);
      expect(finalStateSnapshot?.dynInstr).toBe(3);
      expect(observedReadOnlyErrors.length).toBeGreaterThanOrEqual(3);

      if (options.rewriteHistoryInCall) {
        expect(estimatePairs.length).toBeGreaterThanOrEqual(3);
        for (const [before, after] of estimatePairs) {
          expect(after).toBeGreaterThan(before + 80);
        }
        coverage.rewriteEstimateChecks += 1;
      }

      return {
        finalState: finalStateSnapshot,
        prompts: seenPrompts,
        tools: seenToolSets,
      };
    } finally {
      await session.close();
    }
  }

  async function runCancellationAndRollbackProbe(seedIndex: number, faultTarget: FaultTarget) {
    const rng = mulberry32(40_000_000 + seedIndex * 1_217);
    const scheduler = createSeededScheduler("random", rng.next);
    const stagedState = defineState<number>(`test/comp-dst-staged-${seedIndex}`, () => 0);
    const siblingSignals = new Map<string, AbortSignal | undefined>();
    const lateGate = Promise.withResolvers<void>();

    const buildStack = (
      activeFault: FaultTarget,
      activeScheduler: ReturnType<typeof createSeededScheduler>,
    ): HarnessStack => {
      const enterStage = async (node: FaultTarget, signal?: AbortSignal) => {
        if (node !== activeFault) siblingSignals.set(node, signal);
        if (node === activeFault) {
          await flushQuiescence(1);
          throw new Error(`dst-stage-fault:${node}:${seedIndex}`);
        }
        await activeScheduler.pause(node, signal);
      };
      const cancelMemoryDef = defineMemory({
        namespace: `cancel-mem-${seedIndex}`,
        provider: {
          recall: {
            "turn.started": async ({ abortSignal }) => {
              await enterStage("memory:recall", abortSignal);
              return { messages: [{ content: "Cancel memory.", id: "cm-1" }] };
            },
          },
        },
        scope: "s1",
      });
      const plan = makeEmptyPlan({
        harness: defineHarness([
          defineHarness({
            instructions: async (ctx, below) => {
              const [lower] = await Promise.all([
                below(),
                enterStage("outer:instructions", ctx.abortSignal),
              ]);
              return lower;
            },
            selectTools: async (ctx, below) => {
              const [lower] = await Promise.all([
                below(),
                enterStage("outer:selectTools", ctx.abortSignal),
              ]);
              return lower;
            },
            turnContext: async (ctx, below) => {
              stagedState.update((n) => n + 1);
              const [lower] = await Promise.all([
                below(),
                enterStage("outer:turnContext", ctx.abortSignal),
              ]);
              return lower;
            },
          }),
          defineHarness({
            instructions: async (ctx, below) => {
              const [lower] = await Promise.all([
                below(),
                enterStage("inner:instructions", ctx.abortSignal),
              ]);
              return lower;
            },
            selectTools: async (ctx, below) => {
              const [lower] = await Promise.all([
                below(),
                enterStage("inner:selectTools", ctx.abortSignal),
              ]);
              return lower;
            },
            turnContext: async (ctx, below) => {
              stagedState.update((n) => n + 1);
              const [lower] = await Promise.all([
                below(),
                enterStage("inner:turnContext", ctx.abortSignal),
              ]);
              return lower;
            },
          }),
        ]),
        id: `cancel-dst-${seedIndex}`,
        instructions: {
          dynamic: [
            dynamicInstructionsLayer({
              evaluate: async (ctx: DynamicContext) => {
                await ctx.memo(`cancel-instr-${seedIndex}`, async ({ abortSignal }) => {
                  await enterStage("dynamic:instructions", abortSignal);
                  return "ok";
                });
                return defineInstructions({ content: "Dynamic cancel instruction." });
              },
              kind: "instructions",
              logicalPath: "instructions/cancel.ts",
              slug: "cancel",
              sourceId: "instructions/cancel.ts",
              sourceKind: "module",
            }),
            dynamicInstructionsLayer({
              evaluate: async () => {
                if (activeFault !== "none") await lateGate.promise;
                return defineInstructions({ content: "Late post-abort instruction." });
              },
              kind: "instructions",
              logicalPath: "instructions/late.ts",
              slug: "late",
              sourceId: "instructions/late.ts",
              sourceKind: "module",
            }),
          ],
        },
        memory: [
          memoryLayer({
            ...cancelMemoryDef,
            exportName: "default",
            logicalPath: "memory/cancel.ts",
            slot: "cancel",
            sourceId: "memory/cancel.ts",
            sourceKind: "module",
          }),
        ],
        tools: {
          dynamic: [
            toolLayerFor({
              evaluate: async (ctx: DynamicContext) => {
                await ctx.memo(`cancel-tool-${seedIndex}`, async ({ abortSignal }) => {
                  await enterStage("dynamic:tool", abortSignal);
                  return "ok";
                });
                return {
                  cancel_probe_tool: defineTool({
                    description: "Cancel probe.",
                    execute: async () => "ok",
                    inputSchema: EMPTY_SCHEMA,
                  }),
                };
              },
              kind: "tool",
              logicalPath: "tools/cancel.ts",
              slug: "cancel",
              sourceId: "tools/cancel.ts",
              sourceKind: "module",
            }),
          ],
        },
      });
      return createCoreAgent({
        ...assembleAgentPlanLayers(plan),
        id: `cancel-dst-${seedIndex}`,
        model: "openai/gpt-5.4",
      }).harness;
    };

    const ctx = new ContextContainer();
    const sessionId = `cancel-dst-${seedIndex}`;
    ctx.set(SessionIdKey, sessionId);
    ctx.set(SessionKey, { auth: { current: null, initiator: null }, sessionId } as never);
    enterSessionProjection(ctx, undefined);
    const stack = buildStack(faultTarget, scheduler);
    await contextStorage.run(ctx, () =>
      runEffects(
        ctx,
        {
          conversation: [{ content: "hi", role: "user" }],
          written: [
            {
              event: {
                data: { turnId: "turn-1" },
                meta: { at: "2026-01-01T00:00:01.000Z", position: { index: 0, line: 1 } },
                type: "turn.started",
              },
              position: { index: 0, line: 1 },
              progress: false,
              view: initialSessionProjection().view,
            },
          ] as never,
        },
        stack,
      ),
    );

    const runStep = (activeStack: HarnessStack) =>
      contextStorage.run(ctx, () =>
        resolveStep(
          {
            config: { harness: activeStack },
            ctx,
            finalReplyOnly: false,
            session: { rootSessionId: sessionId },
          },
          {
            evaluate: { conversation: [{ content: "hi", role: "user" }] },
            evaluateTurnContext: true,
          },
        ),
      );

    await expect(scheduler.drive(runStep(stack))).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DefinitionFailedError ||
        (error instanceof Error &&
          error.message.includes(`dst-stage-fault:${faultTarget}:${seedIndex}`)),
    );
    expect(siblingSignals.size).toBeGreaterThan(0);
    for (const [node, sig] of siblingSignals) {
      expect(sig?.aborted, `seed=${seedIndex} fault=${faultTarget} sibling=${node}`).toBe(true);
    }
    expect(contextStorage.run(ctx, () => stagedState.get())).toBe(0);

    lateGate.resolve();
    await flushQuiescence(4);
    expect(slotsOf(ctx, "instructions").some((slot) => slot.id === "instructions::late")).toBe(
      false,
    );
    if (faultTarget === "dynamic:tool") {
      expect(slotsOf(ctx, "tool")).toEqual([]);
      expect(readDefinitionsState(ctx).memos?.["tool::cancel"]).toBeUndefined();
    }

    const recoverySched = createSeededScheduler("fifo", rng.next);
    const recovered = await recoverySched.drive(runStep(buildStack("none", recoverySched)));
    expect([...(await recovered.draft.tools()).entries.keys()]).toContain("cancel_probe_tool");
    expect(contextStorage.run(ctx, () => stagedState.get())).toBe(2);
  }

  async function runReadModeIsolationProbe(seedIndex: number) {
    const readState = defineState<number>(`test/comp-dst-read-${seedIndex}`, () => 0);
    let readOnlyCaughtAfterGetTools = false;
    const plan = makeEmptyPlan({
      harness: defineHarness({
        instructions: async (ctx, below) => {
          const tools = await ctx.getTools();
          expect(Object.keys(tools)).toContain("read_probe_tool");
          try {
            readState.update((n) => n + 100);
          } catch {
            readOnlyCaughtAfterGetTools = true;
          }
          return await below();
        },
      }),
      id: `read-dst-${seedIndex}`,
      tools: {
        dynamic: [
          toolLayerFor({
            evaluate: async () => {
              readState.update((n) => n + 1);
              return {
                read_probe_tool: defineTool({
                  description: "Read probe.",
                  execute: async () => "ok",
                  inputSchema: EMPTY_SCHEMA,
                }),
              };
            },
            kind: "tool",
            logicalPath: "tools/read-probe.ts",
            slug: "read-probe",
            sourceId: "tools/read-probe.ts",
            sourceKind: "module",
          }),
        ],
      },
    });
    const stack = createCoreAgent({
      ...assembleAgentPlanLayers(plan),
      id: `read-dst-${seedIndex}`,
      model: "openai/gpt-5.4",
    }).harness;
    const ctx = new ContextContainer();
    const sessionId = `read-dst-${seedIndex}`;
    ctx.set(SessionIdKey, sessionId);
    ctx.set(SessionKey, { auth: { current: null, initiator: null }, sessionId } as never);
    enterSessionProjection(ctx, undefined);

    await contextStorage.run(ctx, () =>
      resolveStep(
        {
          config: { harness: stack },
          ctx,
          finalReplyOnly: false,
          session: { rootSessionId: sessionId },
        },
        {
          evaluate: { conversation: [{ content: "hi", role: "user" }] },
          evaluateTurnContext: false,
        },
      ),
    );
    expect(readOnlyCaughtAfterGetTools).toBe(true);
    expect(contextStorage.run(ctx, () => readState.get())).toBe(1);

    readOnlyCaughtAfterGetTools = false;
    forgetSessionLive(sessionId);
    const readDraft = await contextStorage.run(ctx, () =>
      resolveStep({
        config: { harness: stack },
        ctx,
        finalReplyOnly: false,
        session: { rootSessionId: sessionId },
      }),
    );
    await expect(readDraft.draft.system()).resolves.toBeDefined();
    expect(readOnlyCaughtAfterGetTools).toBe(true);
    expect(contextStorage.run(ctx, () => readState.get())).toBe(2);
    coverage.readModeIsolationChecks += 1;
  }

  it.each(seedBatches)(
    "preserves order-invariance, cancellation rollback, memory anchoring, rewrite estimates, and read-mode isolation across $label",
    async ({ batch }) => {
      captureConsoleOutput();

      for (const seedIndex of batch) {
        const rng = mulberry32(20_262_900 + seedIndex * 977);
        const isFaultSeed = rng.bool(0.35);

        if (isFaultSeed) {
          const faultTarget = FAULT_TARGETS[seedIndex % FAULT_TARGETS.length]!;
          await runCancellationAndRollbackProbe(seedIndex, faultTarget);
          coverage.faultSeeds += 1;
          continue;
        }

        const memoryMode = rng.bool(0.5) ? "append" : "hide";
        if (memoryMode === "append") coverage.appendMemorySeeds += 1;
        else coverage.replaceMemorySeeds += 1;

        const baseOptions = {
          memoryMode,
          observerFault: rng.bool(0.5),
          rewriteHistoryInCall: rng.bool(0.5),
          scopeOnTurn3: (rng.bool(0.5) ? "tenant-b" : null) as "tenant-b" | null,
          seedIndex,
          suppressTurn2: rng.bool(0.6),
        } as const;

        const fifoRun = await runCompositionalSession({
          ...baseOptions,
          scheduleMode: "fifo",
          stateName: `test/comp-dst-state-fifo-${seedIndex}`,
        });
        const altMode = rng.bool(0.5) ? "random" : "lifo";
        const altRun = await runCompositionalSession({
          ...baseOptions,
          scheduleMode: altMode,
          stateName: `test/comp-dst-state-alt-${seedIndex}`,
        });

        expect(altRun, `seed=${seedIndex} schedule=${altMode}`).toEqual(fifoRun);
        coverage.orderInvarianceChecks += 1;

        if (seedIndex % 4 === 0) {
          await runReadModeIsolationProbe(seedIndex);
        }
      }
    },
    60_000,
  );

  it("exercised every compositional harness and cancellation adversarial oracle across the seed corpus", () => {
    if (seedIndices.length < DEFAULT_SEEDS) return;
    expect(coverage.faultSeeds).toBeGreaterThan(0);
    expect(coverage.orderInvarianceChecks).toBeGreaterThan(0);
    expect(coverage.appendMemorySeeds).toBeGreaterThan(0);
    expect(coverage.replaceMemorySeeds).toBeGreaterThan(0);
    expect(coverage.shortCircuitAnchors).toBeGreaterThan(0);
    expect(coverage.scopeSwitchClears).toBeGreaterThan(0);
    expect(coverage.rewriteEstimateChecks).toBeGreaterThan(0);
    expect(coverage.readModeIsolationChecks).toBeGreaterThan(0);
    expect(coverage.historyFreezeChecks).toBeGreaterThan(0);
  });
});
