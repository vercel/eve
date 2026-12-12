import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createChannelAddress } from "#channel/channel-address.js";
import { createSession } from "#channel/session.js";
import { createAgent } from "#embed/create-agent.js";
import type { DeliveryScheduler } from "#testing/workflow-emulator/deliveries.js";
import {
  createTestInProcessRuntime,
  workflowStepHost,
} from "#testing/workflow-emulator/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import type { Delivery } from "#shared/delivery.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import { createScriptedModel, type ScriptedTurn } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const DEFAULT_SEEDS = 50;
const SEED_BASE = 20_261_700;
const BATCHES = 5;
const DELIVERY_TIMEOUT_MS = 5_000;

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Rng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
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

interface SchedulerStats {
  arrivals: number;
  reordered: number;
  staggered: number;
}

function createAdversarialDeliveryScheduler(rng: Rng): {
  readonly scheduler: DeliveryScheduler;
  readonly stats: SchedulerStats;
} {
  const arrivals: (() => Promise<void> | undefined)[] = [];
  const stats: SchedulerStats = { arrivals: 0, reordered: 0, staggered: 0 };
  let flushing: Promise<void> | undefined;

  const flush = async (): Promise<void> => {
    try {
      const initialDelay = rng.int(1, 2);
      for (let step = 0; step < initialDelay; step += 1) await nextMacrotask();
      while (arrivals.length > 0) {
        const pickIndex =
          arrivals.length > 1 && rng.bool(0.7) ? rng.int(0, arrivals.length - 1) : 0;
        if (pickIndex > 0) stats.reordered += 1;
        const [land] = arrivals.splice(pickIndex, 1);
        const pulled = land!();
        if (pulled !== undefined) await Promise.race([pulled, nextMacrotask()]);
        if (arrivals.length > 0 && rng.bool(0.45)) {
          stats.staggered += 1;
          await nextMacrotask();
        }
      }
    } finally {
      flushing = undefined;
      if (arrivals.length > 0) flushing = flush();
    }
  };

  const scheduler: DeliveryScheduler = {
    arrive(land) {
      stats.arrivals += 1;
      arrivals.push(land);
      flushing ??= flush();
    },
    async heard() {
      await nextMacrotask();
      while (flushing !== undefined) await flushing;
    },
  };

  return { scheduler, stats };
}

type MessageMode = "approval" | "text" | "tool";

type Action =
  | { readonly kind: "send"; readonly mode: MessageMode; readonly steer: boolean }
  | { readonly kind: "cancel" }
  | { readonly kind: "clear" }
  | { readonly kind: "compact" }
  | { readonly kind: "answer"; readonly decision: "approve" | "deny" };

interface WorkloadStep {
  readonly action: Action;
  readonly delayMacrotasks: number;
}

function generateWorkload(rng: Rng): {
  readonly initialMode: MessageMode;
  readonly steps: readonly WorkloadStep[];
} {
  const initialMode = rng.pick(["text", "tool", "tool", "approval"] as const);
  const length = rng.int(4, 7);
  const steps: WorkloadStep[] = [];
  for (let index = 0; index < length; index += 1) {
    const roll = rng.next();
    let action: Action;
    if (roll < 0.36) {
      action = {
        kind: "send",
        mode: rng.pick(["text", "tool", "approval"] as const),
        steer: rng.bool(0.65),
      };
    } else if (roll < 0.52) {
      action = { kind: "cancel" };
    } else if (roll < 0.66) {
      action = { kind: "clear" };
    } else if (roll < 0.8) {
      action = { kind: "compact" };
    } else {
      action = {
        decision: rng.pick(["approve", "approve", "deny"] as const),
        kind: "answer",
      };
    }
    steps.push({
      action,
      delayMacrotasks: rng.bool(0.6) ? 0 : rng.int(1, 2),
    });
  }
  return { initialMode, steps };
}

function parsePromptTag(
  options: LanguageModelV4CallOptions,
): { readonly mode: MessageMode; readonly serial: string } | undefined {
  let matched: { readonly mode: MessageMode; readonly serial: string } | undefined;
  let matchedIndex = -1;
  for (let index = 0; index < options.prompt.length; index += 1) {
    const message = options.prompt[index]!;
    if (message.role !== "user") continue;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
    const found = /mode=(text|tool|approval) serial=([a-z0-9-]+)/.exec(text);
    if (found) {
      matched = { mode: found[1] as MessageMode, serial: found[2]! };
      matchedIndex = index;
    }
  }
  if (matched === undefined) return undefined;
  const toolDone = options.prompt
    .slice(matchedIndex + 1)
    .some(
      (message) =>
        message.role === "tool" &&
        message.content.some(
          (part) => part.type === "tool-result" && part.toolCallId === `call-${matched!.serial}`,
        ),
    );
  return toolDone ? { mode: "text", serial: matched.serial } : matched;
}

function scriptedReply(options: LanguageModelV4CallOptions): ScriptedTurn {
  const tag = parsePromptTag(options);
  if (tag === undefined || tag.mode === "text") {
    return `ok:${tag?.serial ?? "plain"}`;
  }
  if (tag.mode === "tool") {
    return {
      toolCall: {
        id: `call-${tag.serial}`,
        input: { label: tag.serial },
        name: "work_tool",
      },
    };
  }
  return {
    toolCall: {
      id: `call-${tag.serial}`,
      input: { label: tag.serial },
      name: "approve_tool",
    },
  };
}

interface CoverageTotals {
  approvals: number;
  cancels: number;
  clears: number;
  compacts: number;
  reordered: number;
  steers: number;
  toolRuns: number;
}

interface SeedSummary {
  readonly seed: number;
  readonly violations: readonly Violation[];
  readonly stats: CoverageTotals;
}

async function inspectStream(
  runtime: ReturnType<typeof createTestInProcessRuntime>,
  sessionId: string,
): Promise<{
  readonly openIds: readonly string[];
  readonly activeTurnId: string | undefined;
  readonly violations: readonly Violation[];
  readonly lineCount: number;
}> {
  const checker = createStreamChecker({ validate: schemaViolation });
  const violations: Violation[] = [];
  const view = emptySessionView();
  let position = 0;
  for await (const record of await runtime.getLineStream(sessionId, { follow: false })) {
    if (!isStoredLine(record)) {
      throw new Error(`Line ${position} is not a valid StoredLine.`);
    }
    violations.push(...checker.check(record, position));
    foldLine(view, record, position);
    position += 1;
  }
  return {
    activeTurnId: activeTurn(view)?.turnId,
    lineCount: position,
    openIds: openRequests(view).map((request) => request.interactionId),
    violations,
  };
}

let sharedAgentPromise: ReturnType<typeof createAgent> | undefined;
let sharedToolRuns = 0;

function getSharedAgent() {
  if (sharedAgentPromise === undefined) {
    const scripted = createScriptedModel(
      (options) => {
        scripted.calls.length = 0;
        return scriptedReply(options);
      },
      {
        chunkDelayInMs: null,
      },
    );
    const { model } = scripted;
    sharedAgentPromise = createAgent({
      instructions: "Follow each instruction concisely.",
      model: markMockModel(model),
      modelContextWindowTokens: 128_000,
      name: "local-actor-dst",
      tools: {
        approve_tool: defineTool({
          approval: always(),
          description: "Approval-gated tool.",
          execute: async ({ label }) => ({ approved: label }),
          inputSchema: z.object({ label: z.string() }),
        }),
        work_tool: defineTool({
          description: "Short async tool.",
          execute: async ({ label }) => {
            sharedToolRuns += 1;
            await nextMacrotask();
            return { done: label };
          },
          inputSchema: z.object({ label: z.string() }),
        }),
      },
    });
  }
  return sharedAgentPromise;
}

async function runSeed(seed: number): Promise<SeedSummary> {
  const rng = mulberry32(seed);
  const { scheduler, stats: schedStats } = createAdversarialDeliveryScheduler(rng);
  const workload = generateWorkload(rng);
  const toolRunsBefore = sharedToolRuns;
  const coverage: CoverageTotals = {
    approvals: 0,
    cancels: 0,
    clears: 0,
    compacts: 0,
    reordered: 0,
    steers: 0,
    toolRuns: 0,
  };

  const agent = await getSharedAgent();

  const runtime = createTestInProcessRuntime(
    { agent },
    {
      disposeGraceMs: 500,
      stepHost: { ...workflowStepHost(), deliveries: scheduler },
    },
  );

  const tracked: { readonly label: string; readonly delivery: Delivery }[] = [];
  const answeredIds = new Set<string>();

  try {
    const continuationToken = `local-dst:${seed}`;
    const address = createChannelAddress({
      adapter: { kind: "http" },
      channelName: "http",
      continuationToken,
      runtime,
    });

    const initial = await address.send(`mode=${workload.initialMode} serial=s0`, {
      auth: null,
      turnPolicy: "steer",
    });
    tracked.push({ delivery: initial, label: `initial:${workload.initialMode}` });
    const session = createSession(initial.sessionId, runtime);

    const streamAbort = new AbortController();
    const drainAnswers: { readonly label: string; readonly delivery: Delivery }[] = [];
    const pendingOpen: string[] = [];
    let allowAutoApprove = false;

    const answerPending = async (
      decision: "approve" | "deny",
      target: { readonly label: string; readonly delivery: Delivery }[],
      prefix: string,
    ): Promise<number> => {
      let count = 0;
      while (pendingOpen.length > 0) {
        const interactionId = pendingOpen.shift()!;
        if (answeredIds.has(interactionId)) continue;
        answeredIds.add(interactionId);
        coverage.approvals += 1;
        const delivery = await session.respond([{ interactionId, optionId: decision }], {
          auth: null,
        });
        target.push({ delivery, label: `${prefix}:${decision}` });
        count += 1;
      }
      return count;
    };

    const watcher = (async () => {
      const reader = (
        await runtime.getEventStream(initial.sessionId, { signal: streamAbort.signal })
      ).getReader();
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          if (next.value.type === "interaction.opened") {
            pendingOpen.push(next.value.data.interactionId);
            if (allowAutoApprove) {
              await answerPending("approve", drainAnswers, "drain-answer");
            }
          }
        }
      } catch {
      } finally {
        reader.releaseLock();
      }
    })();

    const fired: Promise<void>[] = [];
    for (let index = 0; index < workload.steps.length; index += 1) {
      const step = workload.steps[index]!;
      for (let tick = 0; tick < step.delayMacrotasks; tick += 1) await nextMacrotask();
      const serial = `s${index + 1}`;
      const { action } = step;

      if (action.kind === "send") {
        if (action.steer) coverage.steers += 1;
        fired.push(
          address
            .send(`mode=${action.mode} serial=${serial}`, {
              auth: null,
              turnPolicy: action.steer ? "steer" : "queue",
            })
            .then((delivery) => {
              tracked.push({ delivery, label: `send:${action.mode}:${serial}` });
            }),
        );
      } else if (action.kind === "cancel") {
        coverage.cancels += 1;
        fired.push(
          session.cancel().then((delivery) => {
            tracked.push({ delivery, label: `cancel:${serial}` });
          }),
        );
      } else if (action.kind === "clear") {
        coverage.clears += 1;
        fired.push(
          session.clear().then((delivery) => {
            tracked.push({ delivery, label: `clear:${serial}` });
          }),
        );
      } else if (action.kind === "compact") {
        coverage.compacts += 1;
        fired.push(
          session.compact().then((delivery) => {
            tracked.push({ delivery, label: `compact:${serial}` });
          }),
        );
      } else {
        fired.push(answerPending(action.decision, tracked, "answer").then(() => undefined));
      }
    }

    await Promise.all(fired);

    const assertSettled = async (
      items: readonly { readonly label: string; readonly delivery: Delivery }[],
    ) => {
      await Promise.all(
        items.map(async ({ delivery, label }) => {
          const result = await delivery.result({
            signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
          });
          expect(result.sessionId, `seed ${seed} (${label})`).toBe(initial.sessionId);
          expect(
            ["handled", "awaiting-input", "applied", "ignored", "refused", "failed"],
            `seed ${seed} (${label})`,
          ).toContain(result.outcome);
        }),
      );
    };

    try {
      allowAutoApprove = true;
      await answerPending("approve", drainAnswers, "drain-answer");
      await assertSettled(tracked);
      await answerPending("approve", drainAnswers, "drain-answer");
      const probe = await address.send("mode=text serial=final", {
        auth: null,
        turnPolicy: "queue",
      });
      const probeResult = await probe.result({
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      expect(probeResult.outcome, `seed ${seed} final probe`).toBe("handled");
      await assertSettled(drainAnswers);
    } finally {
      streamAbort.abort();
      await watcher;
    }

    await scheduler.heard();
    await runtime.idle();

    const finalSnapshot = await inspectStream(runtime, initial.sessionId);
    expect(finalSnapshot.lineCount, `seed ${seed} line count`).toBeGreaterThan(0);
    expect(finalSnapshot.openIds, `seed ${seed} dangling interactions`).toEqual([]);
    expect(finalSnapshot.activeTurnId, `seed ${seed} dangling active turn`).toBeUndefined();

    coverage.reordered = schedStats.reordered;
    coverage.toolRuns = sharedToolRuns - toolRunsBefore;
    return {
      seed,
      stats: coverage,
      violations: finalSnapshot.violations,
    };
  } finally {
    await runtime.dispose();
  }
}

const replaySeed = process.env.DST_SEED;
const rawSeedCount = process.env.DST_SEEDS;
const seedCount = Number(rawSeedCount ?? DEFAULT_SEEDS);
const seedBase = Number(process.env.DST_SEED_BASE ?? SEED_BASE);
const seeds =
  replaySeed === undefined
    ? Array.from({ length: seedCount }, (_, index) => seedBase + index)
    : [Number(replaySeed)];
const batches = Array.from({ length: Math.min(BATCHES, seeds.length) }, (_, batch) =>
  seeds.filter((_, index) => index % BATCHES === batch),
);
const batchTimeoutMs = rawSeedCount === undefined ? 30_000 : 600_000;

describe("LocalRuntime adversarial delivery scheduling DST", () => {
  const totals: CoverageTotals = {
    approvals: 0,
    cancels: 0,
    clears: 0,
    compacts: 0,
    reordered: 0,
    steers: 0,
    toolRuns: 0,
  };

  it.each(batches.map((batch, index) => [index + 1, batch] as const))(
    "holds stream contracts and sound projection under cross-token delivery permutations on batch %i",
    async (_index, batch) => {
      captureConsoleOutput();
      for (const seed of batch) {
        const result = await runSeed(seed);
        expect(result.violations, `seed ${seed} stream violations`).toEqual([]);
        for (const key of Object.keys(totals) as (keyof CoverageTotals)[]) {
          totals[key] += result.stats[key];
        }
      }
    },
    batchTimeoutMs,
  );

  it("exercised every adversarial race category across the seed corpus", () => {
    if (rawSeedCount !== undefined) {
      process.stderr.write(
        `LocalRuntime DST coverage over ${seeds.length} seeds: ${JSON.stringify(totals)}\n`,
      );
    }
    if (seeds.length < DEFAULT_SEEDS) return;
    for (const [category, count] of Object.entries(totals)) {
      expect(count, `${category} across ${seeds.length} seeds`).toBeGreaterThan(0);
    }
  });
});
