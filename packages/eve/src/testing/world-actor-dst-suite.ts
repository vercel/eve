import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";

import type { World } from "#compiled/@workflow/world/index.js";
import { z } from "#compiled/zod/index.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { WorldDeliverResult } from "#hosts/world/world-actor.js";
import { createWorldAgentRuntime, type WorldAgentRuntime } from "#hosts/world/world-subagents.js";
import { storedProjection } from "#harness/session-machine/view.js";
import {
  createSimulatedWorld,
  type SimulatedFault,
  type SimulatedOp,
  type SimulatedWorld,
} from "#testing/simulated-world.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { defineTool } from "#tools/definition.js";

const LEASE_MS = 30_000;
const SLEEP_MS = 5_000;
const HEAL_ROUNDS = 40;
const OP_BOUND_MS = 4_000;
const FRESH_SEED_BASE = Number(process.env.DST_SEED_BASE ?? 20_261_208);
const DEFAULT_SEEDS = 100;
const BATCHES = 10;
const EXPECTED =
  /simulated (?:transient|ambiguous|SIGKILL)|Lost WorldActor lease|Failed to commit WorldActor state|stream lost its takeover marker|has unwritten lines|Failed to enqueue into WorldActor/;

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

type Mode = "text" | "tool" | "approval" | "durable" | "hang";
type Point = "model" | "delta" | "tool" | "checkpoint" | "stream";
type Action = "kill" | "steal" | "cutoff";

interface Chaos {
  readonly at: Point;
  readonly action: Action;
}

type Op =
  | {
      readonly kind: "send";
      readonly worker: number;
      readonly mode: Mode;
      readonly detach: boolean;
      readonly chaos?: Chaos;
    }
  | { readonly kind: "tab"; readonly worker: number }
  | { readonly kind: "answer"; readonly worker: number; readonly approve: boolean }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "pump" }
  | { readonly kind: "kill"; readonly worker: number }
  | { readonly kind: "cancel"; readonly worker: number };

interface Stats {
  seeds: number;
  encryptedSeeds: number;
  holdSeeds: number;
  kills: number;
  steals: number;
  cutoffs: number;
  poisonPills: number;
  supersededWrites: number;
  transientFaults: number;
  ambiguousFaults: number;
  queueDeliveries: number;
  takeoverMarkers: number;
  filteredChunks: number;
  liveDeltas: number;
  seekedReads: number;
  settledTurns: number;
  toolRuns: number;
  deliveries: number;
}

const emptyStats = (): Stats => ({
  ambiguousFaults: 0,
  cutoffs: 0,
  deliveries: 0,
  encryptedSeeds: 0,
  holdSeeds: 0,
  kills: 0,
  liveDeltas: 0,
  poisonPills: 0,
  queueDeliveries: 0,
  seekedReads: 0,
  seeds: 0,
  settledTurns: 0,
  steals: 0,
  supersededWrites: 0,
  takeoverMarkers: 0,
  toolRuns: 0,
  transientFaults: 0,
  filteredChunks: 0,
});

function generateWorkload(rng: Rng, workers: number): Op[] {
  const worker = () => rng.int(0, workers - 1);
  const ops: Op[] = [];
  const length = rng.int(4, 9);
  for (let index = 0; index < length; index += 1) {
    const roll = rng.next();
    if (index === 0 || roll < 0.45) {
      const mode = rng.pick(["text", "text", "tool", "approval", "durable", "hang"] as const);
      const at = rng.pick(
        mode === "text"
          ? (["model", "delta", "checkpoint", "stream"] as const)
          : mode === "tool" || mode === "approval"
            ? (["model", "tool", "checkpoint", "stream"] as const)
            : (["model", "checkpoint", "stream"] as const),
      );
      ops.push({
        ...(mode !== "hang" &&
          rng.bool(0.55) && {
            chaos: { action: rng.pick(["kill", "steal", "steal", "cutoff"] as const), at },
          }),
        detach: rng.bool(0.35),
        kind: "send",
        mode,
        worker: worker(),
      });
    } else if (roll < 0.55) ops.push({ kind: "tab", worker: worker() });
    else if (roll < 0.67) ops.push({ approve: rng.bool(0.75), kind: "answer", worker: worker() });
    else if (roll < 0.79)
      ops.push({ kind: "advance", ms: rng.pick([1_000, SLEEP_MS + 1, LEASE_MS + 1] as const) });
    else if (roll < 0.88) ops.push({ kind: "pump" });
    else if (roll < 0.95) ops.push({ kind: "kill", worker: worker() });
    else ops.push({ kind: "cancel", worker: worker() });
  }
  return ops;
}

const TOOL_OF: Readonly<Record<Exclude<Mode, "text">, string>> = {
  approval: "deploy",
  durable: "poll_job",
  hang: "stall",
  tool: "read_status",
};

function replyFor(options: LanguageModelV3CallOptions): {
  readonly text?: string;
  readonly call?: { readonly id: string; readonly name: string; readonly input: unknown };
} {
  let command: { readonly mode: Mode; readonly serial: string } | undefined;
  let commandAt = -1;
  options.prompt.forEach((message, index) => {
    if (message.role !== "user") return;
    for (const part of message.content) {
      const match = part.type === "text" ? /cmd:(\w+):(\d+)/.exec(part.text) : null;
      if (match === null) continue;
      command = { mode: match[1] as Mode, serial: match[2]! };
      commandAt = index;
    }
  });
  if (command === undefined) return { text: "Nothing to do." };
  const { mode, serial } = command;
  const since = options.prompt.slice(commandAt + 1);
  const answered = since.some(
    (message) =>
      message.role === "tool" &&
      message.content.some(
        (part) => part.type === "tool-result" && part.toolCallId.startsWith(`${mode}-${serial}.`),
      ),
  );
  if (mode === "text" || answered) return { text: `Done ${mode}-${serial} with a streamed reply.` };
  const attempt = `${serial}.${since.length}`;
  return {
    call: { id: `${mode}-${attempt}`, input: { subject: `s${attempt}` }, name: TOOL_OF[mode] },
  };
}

interface Worker {
  readonly index: number;
  generation: number;
  dead: boolean;
  cutoff: AbortController;
  runtime: WorldAgentRuntime;
}

interface Tracked {
  readonly label: string;
  readonly deliveryId: string;
  readonly input: Parameters<WorldAgentRuntime["deliver"]>[1];
  acknowledged: boolean;
  settled: boolean;
  error?: string;
}

interface Seed {
  readonly seed: number;
  readonly violations: string[];
  readonly trace: string[];
}

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 4, total: 4 },
  outputTokens: { reasoning: 0, text: 2, total: 2 },
};

async function settleMicrotasks(rounds = 8): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function bounded<T>(work: Promise<T>, ms = OP_BOUND_MS): Promise<T | "timeout"> {
  return Promise.race([
    work,
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms).unref?.()),
  ]);
}

const keyOf = (seed: number) => (runId: string) => {
  const out = new Uint8Array(32);
  const text = new TextEncoder().encode(`${seed}:${runId}`);
  for (let index = 0; index < text.length; index += 1) {
    out[index % 32] = out[index % 32]! ^ text[index]!;
  }
  return out;
};

async function runSeed(seed: number, stats: Stats, verbose = false): Promise<Seed> {
  const recentErrors: string[] = [];
  const expected = (message: string) => {
    recentErrors.push(message.slice(0, 160));
    if (recentErrors.length > 8) recentErrors.shift();
    return EXPECTED.test(message);
  };
  const rng = mulberry32(seed);
  const faultRng = mulberry32(seed ^ 0x5bd1e995);
  const violations: string[] = [];
  const trace: string[] = [];
  const encrypted = rng.bool(0.5);
  const hold = rng.bool(0.3);
  const workerCount = rng.int(2, 3);
  const rates = rng.pick([
    { ambiguous: 0.01, transient: 0.02 },
    { ambiguous: 0.03, transient: 0.05 },
    { ambiguous: 0.06, transient: 0.08 },
  ] as const);
  stats.seeds += 1;
  if (encrypted) stats.encryptedSeeds += 1;
  if (hold) stats.holdSeeds += 1;

  let clock = 1_700_000_000_000;
  let healed = false;
  const secret = `secret-${seed}`;
  const sessionId = `dst-${seed}`;
  const toolRuns = new Map<string, number>();
  let pendingChaos: (Chaos & { readonly worker: number }) | undefined;

  const fault = (op: SimulatedOp, detail: string): SimulatedFault => {
    if (healed) return undefined;
    if (op === "events.list" || op === "runs.get" || op === "hooks.getByToken") {
      if (faultRng.bool(rates.transient / 4)) {
        stats.transientFaults += 1;
        return "transient";
      }
      return undefined;
    }
    if (op !== "events.create" && op !== "streams.write" && op !== "queue") return undefined;
    if (detail.startsWith("run_created")) return undefined;
    if (faultRng.bool(rates.transient)) {
      stats.transientFaults += 1;
      return "transient";
    }
    if (op !== "queue" && faultRng.bool(rates.ambiguous)) {
      stats.ambiguousFaults += 1;
      return "ambiguous";
    }
    return undefined;
  };
  const sim: SimulatedWorld = createSimulatedWorld({
    fault,
    key: encrypted ? keyOf(seed) : undefined,
    now: () => clock,
    queueHold: hold,
  });

  const workers: Worker[] = [];
  const hang = () => new Promise<never>(() => undefined);

  const trigger = async (worker: Worker, at: Point): Promise<"continue" | "dead"> => {
    if (worker.dead) return "dead";
    const plan = pendingChaos;
    if (plan === undefined || plan.at !== at || plan.worker !== worker.index) return "continue";
    pendingChaos = undefined;
    trace.push(`chaos ${plan.action} at ${at} on worker ${worker.index}`);
    if (plan.action === "kill") {
      stats.kills += 1;
      worker.dead = true;
      return "dead";
    }
    if (plan.action === "cutoff") {
      stats.cutoffs += 1;
      worker.cutoff.abort();
      return "continue";
    }
    stats.steals += 1;
    clock += LEASE_MS + 1;
    const thief = workers[(worker.index + 1) % workers.length]!;
    if (!thief.dead) {
      const stolen = await bounded(thief.runtime.wake(sessionId).catch((error: unknown) => error));
      if (stolen instanceof Error && !expected(stolen.message)) {
        violations.push(`steal wake failed unexpectedly: ${stolen.message}`);
      }
    }
    return "continue";
  };

  const modelFor = (worker: Worker) =>
    new MockLanguageModelV3({
      doStream: async (options) => {
        if ((await trigger(worker, "model")) === "dead") return hang();
        const reply = replyFor(options);
        const live = worker;
        return {
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            async start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] });
              if (reply.text !== undefined) {
                controller.enqueue({ id: "t", type: "text-start" });
                const words = reply.text.split(" ");
                for (let index = 0; index < words.length; index += 1) {
                  controller.enqueue({
                    delta: `${index === 0 ? "" : " "}${words[index]}`,
                    id: "t",
                    type: "text-delta",
                  });
                  if (index === 1 && (await trigger(live, "delta")) === "dead") return;
                  await Promise.resolve();
                }
                controller.enqueue({ id: "t", type: "text-end" });
              } else {
                controller.enqueue({
                  input: JSON.stringify(reply.call!.input),
                  toolCallId: reply.call!.id,
                  toolName: reply.call!.name,
                  type: "tool-call",
                });
              }
              controller.enqueue({
                finishReason:
                  reply.text !== undefined
                    ? { raw: "stop", unified: "stop" }
                    : { raw: "tool_calls", unified: "tool-calls" },
                type: "finish",
                usage,
              });
              controller.close();
            },
          }),
        };
      },
    });

  const toolsFor = (worker: Worker) => {
    const ran = (callId: string) => {
      stats.toolRuns += 1;
      toolRuns.set(callId, (toolRuns.get(callId) ?? 0) + 1);
      if ((toolRuns.get(callId) ?? 0) > 1) violations.push(`tool call "${callId}" executed twice`);
    };
    return {
      deploy: defineTool({
        approval: () => "user-approval" as const,
        description: "Deploy.",
        execute: async ({ subject }, ctx) => {
          if ((await trigger(worker, "tool")) === "dead") return hang();
          ran(ctx.callId);
          return { deployed: `TOOL-${secret}-${subject}` };
        },
        inputSchema: z.object({ subject: z.string() }),
      }),
      poll_job: defineResumableTool<{ readonly subject: string }, { readonly subject: string }>({
        description: "Poll a job, then wait.",
        inputSchema: z.object({ subject: z.string() }),
        onSteer: "keep",
        resume: ({ subject }) => ({ done: { polled: `TOOL-${secret}-${subject}` } }),
        start: ({ subject }, ctx) => ({
          state: { subject },
          wait: { wakeAt: ctx.now() + SLEEP_MS },
        }),
      }),
      read_status: defineTool({
        description: "Read status.",
        execute: async ({ subject }, ctx) => {
          if ((await trigger(worker, "tool")) === "dead") return hang();
          ran(ctx.callId);
          return { status: `TOOL-${secret}-${subject}` };
        },
        inputSchema: z.object({ subject: z.string() }),
      }),
      stall: defineTool({
        description: "Never finishes.",
        execute: async (_input, ctx): Promise<string> => {
          ran(ctx.callId);
          stats.cutoffs += 1;
          worker.cutoff.abort();
          return hang();
        },
        inputSchema: z.object({ subject: z.string() }),
      }),
    };
  };

  const worldFor = (worker: Worker): World => {
    const wrap = (target: object, path: string): object =>
      new Proxy(target, {
        get(inner, key, receiver) {
          const value = Reflect.get(inner, key, receiver) as unknown;
          if (
            key === "events" ||
            key === "streams" ||
            key === "hooks" ||
            key === "runs" ||
            key === "steps"
          ) {
            return wrap(value as object, String(key));
          }
          if (typeof value !== "function" || key === "createQueueHandler") return value;
          return async (...args: unknown[]) => {
            if (worker.dead) throw new Error("simulated SIGKILL");
            const isStreamWrite = path === "streams" && (key === "write" || key === "writeMulti");
            if (isStreamWrite && (await trigger(worker, "stream")) === "dead") {
              throw new Error("simulated SIGKILL");
            }
            try {
              const result = await (value as (...a: unknown[]) => unknown).apply(inner, args);
              const data = args[1] as { eventType?: string; eventData?: { stepName?: string } };
              if (
                path === "events" &&
                key === "create" &&
                (data?.eventData?.stepName === "eve.checkpoint" ||
                  data?.eventData?.stepName === "eve.delta") &&
                (await trigger(worker, "checkpoint")) === "dead"
              ) {
                throw new Error("simulated SIGKILL");
              }
              return result;
            } catch (error) {
              if ((error as Error).name === "InBandSupersededError") stats.supersededWrites += 1;
              throw error;
            }
          };
        },
      });
    return wrap(sim.world, "") as World;
  };

  const spawn = (index: number, generation: number): Worker => {
    const worker = {
      cutoff: new AbortController(),
      dead: false,
      generation,
      index,
    } as Worker;
    worker.runtime = createWorldAgentRuntime(
      {
        instructions: "Follow cmd markers.",
        model: modelFor(worker),
        modelContextWindowTokens: 128_000,
        name: "dst",
        tools: toolsFor(worker),
      },
      {
        capabilities: { requestInput: true },
        handoverReserveMs: 30_000,
        leaseMs: LEASE_MS,
        maxDurationMs: 120_000,
        now: () => clock,
        ownerId: `worker-${index}-${generation}`,
        world: worldFor(worker),
      },
    );
    return worker;
  };
  for (let index = 0; index < workerCount; index += 1) workers.push(spawn(index, 0));
  const reader = createWorldAgentRuntime(
    {
      instructions: "Read.",
      model: modelFor(workers[0]!),
      modelContextWindowTokens: 128_000,
      name: "dst",
    },
    { now: () => clock, world: sim.world },
  );
  const seekedWorld: World = {
    ...sim.world,
    streams: {
      ...sim.world.streams,
      get(runId, name, startIndex) {
        if ((startIndex ?? 0) > 0) stats.seekedReads += 1;
        return sim.world.streams.get(runId, name, startIndex);
      },
    },
  };
  const seekReader = createWorldAgentRuntime(
    {
      instructions: "Read seeked.",
      model: modelFor(workers[0]!),
      modelContextWindowTokens: 128_000,
      name: "dst",
    },
    { now: () => clock, world: seekedWorld },
  );

  const restart = (worker: Worker) => {
    workers[worker.index] = spawn(worker.index, worker.generation + 1);
  };
  const alive = (index: number) => {
    const worker = workers[index]!;
    if (worker.dead) restart(worker);
    return workers[index]!;
  };

  const tracked: Tracked[] = [];
  const running: Promise<unknown>[] = [];
  let serial = 0;
  const send = async (worker: Worker, entry: Tracked, detach: boolean) => {
    worker.cutoff = new AbortController();
    trace.push(`deliver ${entry.label} via worker-${worker.index}-${worker.generation}`);
    const work = worker.runtime
      .deliver(sessionId, entry.input, { cutoffSignal: worker.cutoff.signal })
      .then(
        (result: WorldDeliverResult) => {
          entry.acknowledged = true;
          entry.settled = true;
          stats.deliveries += 1;
          if (result.handover === true) trace.push(`${entry.label} handed over`);
        },
        (error: unknown) => {
          entry.settled = true;
          entry.error = error instanceof Error ? error.message : String(error);
          if (!expected(entry.error)) {
            violations.push(`${entry.label} failed unexpectedly: ${entry.error}`);
          }
        },
      );
    running.push(work);
    if (!detach) await bounded(work);
    await settleMicrotasks();
  };

  const pump = async () => {
    for (let guard = 0; guard < 25; guard += 1) {
      const due = sim.queued.filter((entry) => entry.deliverAt <= clock);
      if (due.length === 0) return;
      for (const entry of due) {
        const index = sim.queued.indexOf(entry);
        if (index === -1) continue;
        sim.queued.splice(index, 1);
        const worker = alive(rng.int(0, workers.length - 1));
        worker.cutoff = new AbortController();
        entry.deliveries += 1;
        stats.queueDeliveries += 1;
        const outcome = await bounded(
          worker.runtime
            .handleQueueMessage(
              entry.message,
              { deliveryCount: entry.deliveries, invocationStartedAt: clock },
              { cutoffSignal: worker.cutoff.signal },
            )
            .then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            ),
        );
        if (outcome === "timeout") {
          entry.deliverAt = clock + LEASE_MS;
          sim.queued.push(entry);
          continue;
        }
        if ("error" in outcome) {
          const message =
            outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          if (!expected(message)) violations.push(`queue delivery failed unexpectedly: ${message}`);
          entry.deliverAt = clock + 1_000;
          sim.queued.push(entry);
          continue;
        }
        const timeout = (outcome.value as { timeoutSeconds?: number } | undefined)?.timeoutSeconds;
        if (typeof timeout === "number") {
          entry.deliverAt = clock + timeout * 1000;
          sim.queued.push(entry);
        }
      }
      await settleMicrotasks();
    }
  };

  const quietly = async <T>(read: () => Promise<T>): Promise<T> => {
    const previous = healed;
    healed = true;
    try {
      return await read();
    } finally {
      healed = previous;
    }
  };
  const openInteractions = () => {
    const owner = workers.find((worker) => !worker.dead) ?? alive(0);
    return quietly(() => owner.runtime.pending(sessionId));
  };

  const answer = async (worker: Worker, approve: boolean) => {
    const [request] = await openInteractions().catch(() => []);
    if (request === undefined) return;
    serial += 1;
    const deliveryId = `answer-${serial}`;
    const entry: Tracked = {
      acknowledged: false,
      deliveryId,
      input: {
        answers: [
          {
            deliveryId,
            interactionId: request.row.interactionId,
            optionId: approve ? "approve" : "deny",
            responseId: `r-${serial}`,
          },
        ],
        deliveries: [{ deliveryId, parts: [] }],
      },
      label: `answer#${serial}`,
      settled: false,
    };
    tracked.push(entry);
    await send(worker, entry, false);
  };

  const ops = generateWorkload(rng, workers.length);
  let follower: Promise<void> | undefined;
  let seekedFollower: Promise<void> | undefined;
  let seekStart: number | undefined;
  const live = new AbortController();
  const liveLines: { seq: number; line: StoredLine }[] = [];
  const seekedLines: { seq: number; line: StoredLine }[] = [];

  for (const op of ops) {
    trace.push(JSON.stringify(op));
    if (op.kind === "send" || op.kind === "tab") {
      serial += 1;
      const mode = op.kind === "tab" ? "text" : op.mode;
      const deliveryId = `d-${serial}`;
      const message = `cmd:${mode}:${serial} ${secret}`;
      const entry: Tracked = {
        acknowledged: false,
        deliveryId,
        input: { deliveries: [{ deliveryId, parts: [{ kind: "text", text: message }] }], message },
        label: `${op.kind}#${serial}`,
        settled: false,
      };
      tracked.push(entry);
      const worker = alive(op.worker);
      if (op.kind === "send" && op.chaos !== undefined)
        pendingChaos = { ...op.chaos, worker: op.worker };
      await send(worker, entry, op.kind === "tab" || op.detach);
    } else if (op.kind === "answer") {
      await answer(alive(op.worker), op.approve);
    } else if (op.kind === "advance") {
      clock += op.ms;
      await pump();
    } else if (op.kind === "pump") {
      await pump();
    } else if (op.kind === "kill") {
      const worker = workers[op.worker]!;
      if (!worker.dead) {
        stats.kills += 1;
        worker.dead = true;
      }
    } else {
      const outcome = await bounded(
        alive(op.worker)
          .runtime.cancel(sessionId)
          .catch((e: unknown) => e),
      );
      if (outcome instanceof Error && !expected(outcome.message)) {
        violations.push(`cancel failed unexpectedly: ${outcome.message}`);
      }
    }
    if (
      follower === undefined &&
      (await quietly(() => reader.runIdOf(sessionId)).catch(() => undefined))
    ) {
      follower = (async () => {
        try {
          for await (const entry of reader.lines(sessionId, { signal: live.signal })) {
            liveLines.push(entry);
          }
        } catch (error) {
          if (!live.signal.aborted)
            violations.push(`live follower failed: ${(error as Error).message}`);
        }
      })();
    }
    if (seekedFollower === undefined && follower !== undefined && liveLines.length > 0) {
      const snap = await quietly(() => reader.getRecord(sessionId)).catch(() => undefined);
      if (
        snap?.streamSeek !== undefined &&
        snap.streamSeek.seq > 0 &&
        (await quietly(() => seekReader.runIdOf(sessionId)).catch(() => undefined)) !== undefined
      ) {
        seekStart = snap.streamSeek.seq;
        seekedFollower = (async () => {
          try {
            for await (const entry of seekReader.lines(sessionId, {
              signal: live.signal,
              startIndex: seekStart,
            })) {
              seekedLines.push(entry);
            }
          } catch (error) {
            if (!live.signal.aborted)
              violations.push(`seeked follower failed: ${(error as Error).message}`);
          }
        })();
      }
    }
    await settleMicrotasks();
    if (verbose) {
      const now = await quietly(() => reader.getRecord(sessionId)).catch(() => undefined);
      trace.push(
        `  after: ${JSON.stringify({ fence: now?.fence, owner: now?.ownerId, pending: now?.pendingInputs.map((input) => input.deliveries?.[0]?.deliveryId), delivered: now?.deliveredIds, cutoffs: now?.consecutiveCutoffs, turns: now === undefined ? undefined : Object.entries(storedProjection(now.state).view.turns).map(([id, turn]) => `${id}:${(turn as { outcome?: string }).outcome}`) })}`,
      );
    }
  }

  pendingChaos = undefined;
  healed = true;
  let rested = false;
  for (let round = 0; round < HEAL_ROUNDS && !rested; round += 1) {
    for (const worker of workers) if (worker.dead) restart(worker);
    clock += LEASE_MS + SLEEP_MS + 1;
    await pump();
    for (const entry of tracked) {
      if (entry.acknowledged) continue;
      await send(alive(rng.int(0, workers.length - 1)), entry, false);
    }
    const open = await openInteractions().catch(() => []);
    if (open.length > 0) await answer(alive(0), true);
    await settleMicrotasks();
    const current = await reader.getRecord(sessionId);
    trace.push(
      `heal ${round}: ${JSON.stringify({ owner: current?.ownerId, pending: current?.pendingInputs.map((input) => input.deliveries?.[0]?.deliveryId), delivered: current?.deliveredIds, runnable: current?.hasRunnableWork, cutoffs: current?.consecutiveCutoffs, queued: sim.queued.map((entry) => [entry.key, entry.deliverAt - clock]) })}`,
    );
    if (current === undefined) {
      rested = tracked.every((entry) => entry.acknowledged);
      continue;
    }
    const projection = storedProjection(current.state);
    rested =
      tracked.every((entry) => entry.acknowledged) &&
      (current.ownerId === undefined || (current.leaseExpiresAt ?? 0) <= clock) &&
      current.pendingInputs.length === 0 &&
      current.hasRunnableWork !== true &&
      current.cancelRequested !== true &&
      current.wakeAt === undefined &&
      openRequests(projection.view).length === 0 &&
      activeTurnIdOf(projection) === undefined &&
      sim.queued.every(
        (entry) =>
          entry.deliverAt > clock + 60 * 60 * 1000 || entry.key?.startsWith("wake:") !== true,
      );
  }
  const final = await reader.getRecord(sessionId);
  if (!rested) {
    violations.push(
      `stranded session: ${JSON.stringify({
        owner: final?.ownerId,
        pending: final?.pendingInputs.length,
        runnable: final?.hasRunnableWork,
        errors: recentErrors,
        heal: trace.filter((line) => line.startsWith("heal ")).slice(-2),
        unacknowledged: tracked.filter((entry) => !entry.acknowledged).map((entry) => entry.label),
        wakeAt: final?.wakeAt,
      })}`,
    );
  }
  await settleMicrotasks();
  live.abort();
  await follower;
  await seekedFollower;
  const checker = createStreamChecker();
  const replay: { seq: number; line: StoredLine }[] = [];
  for await (const entry of reader.lines(sessionId, { follow: false })) replay.push(entry);
  const deliveryFacts = (deliveryId: string) =>
    replay.flatMap(({ line }) =>
      "facts" in line
        ? (line.facts as { type: string; data?: { deliveryId?: string; outcome?: string } }[])
            .filter((fact) => fact.data?.deliveryId === deliveryId)
            .map(
              (fact) =>
                `${fact.type}${fact.data?.outcome === undefined ? "" : `:${fact.data.outcome}`}`,
            )
        : [],
    );
  for (const entry of tracked) {
    if (
      entry.acknowledged &&
      final !== undefined &&
      final.deliveredIds?.includes(entry.deliveryId) !== true
    ) {
      const view = storedProjection(final.state).view;
      if (view.deliveries[entry.deliveryId] === undefined) {
        violations.push(
          `lost delivery ${entry.label} (${entry.deliveryId}): stream=${JSON.stringify(deliveryFacts(entry.deliveryId))} delivered=${final.deliveredIds?.length ?? 0} pending=${final.pendingInputs.length}`,
        );
      }
    }
  }

  for (const { line, seq } of replay) {
    for (const violation of checker.check(line, seq)) {
      violations.push(`replay ${violation.rule} at ${violation.position}: ${violation.message}`);
    }
    if ("progress" in line && (line.progress as { type?: string }).type === "content.delta") {
      stats.liveDeltas += 1;
    }
    if ("facts" in line) {
      for (const fact of line.facts as { type: string; data?: { error?: { code?: string } } }[]) {
        if (fact.type !== "turn.settled") continue;
        stats.settledTurns += 1;
        if (fact.data?.error?.code === "TURN_DEADLINE_EXCEEDED") stats.poisonPills += 1;
      }
    }
  }
  const liveChecker = createStreamChecker();
  for (const { line, seq } of liveLines) {
    for (const violation of liveChecker.check(line, seq)) {
      violations.push(`live ${violation.rule} at ${violation.position}: ${violation.message}`);
    }
  }
  const prefix = replay.slice(0, liveLines.length);
  if (JSON.stringify(prefix) !== JSON.stringify(liveLines)) {
    const at = liveLines.findIndex(
      (entry, index) => JSON.stringify(entry) !== JSON.stringify(replay[index]),
    );
    violations.push(
      `the live follower saw different lines than the replay at ${at}: live=${JSON.stringify(liveLines[at])?.slice(0, 300)} replay=${JSON.stringify(replay[at])?.slice(0, 300)} (live ${liveLines.length}, replay ${replay.length})`,
    );
  }
  if (seekStart !== undefined) {
    const expectedSeeked = replay
      .filter((entry) => entry.seq >= seekStart!)
      .slice(0, seekedLines.length);
    if (JSON.stringify(expectedSeeked) !== JSON.stringify(seekedLines)) {
      const at = seekedLines.findIndex(
        (entry, index) => JSON.stringify(entry) !== JSON.stringify(expectedSeeked[index]),
      );
      violations.push(
        `the seeked follower (start=${seekStart}) diverged from chunk-0 replay at ${at}: seeked=${JSON.stringify(seekedLines[at])?.slice(0, 300)} replay=${JSON.stringify(expectedSeeked[at])?.slice(0, 300)}`,
      );
    }
  }
  if (final?.streamSeek !== undefined && final.streamSeek.seq > 0) {
    const finalSeekStart = final.streamSeek.seq;
    const expectedTail = replay.filter((entry) => entry.seq >= finalSeekStart);
    const tailAbort = new AbortController();
    const tailSeen: { seq: number; line: StoredLine }[] = [];
    const postHealReader = createWorldAgentRuntime(
      {
        instructions: "Post-heal seek.",
        model: modelFor(workers[0]!),
        modelContextWindowTokens: 128_000,
        name: "dst",
      },
      { now: () => clock, world: seekedWorld },
    );
    if (expectedTail.length > 0) {
      for await (const entry of postHealReader.lines(sessionId, {
        follow: true,
        signal: tailAbort.signal,
        startIndex: finalSeekStart,
      })) {
        tailSeen.push(entry);
        if (tailSeen.length >= expectedTail.length) tailAbort.abort();
      }
      if (JSON.stringify(tailSeen) !== JSON.stringify(expectedTail)) {
        violations.push(
          `post-heal seeked read (start=${finalSeekStart}) diverged from chunk-0 replay (${tailSeen.length} vs ${expectedTail.length} lines)`,
        );
      }
    }
  }
  const runId = await reader.runIdOf(sessionId);
  if (runId !== undefined) {
    const chunks = sim.streamChunks(runId, `strm_${runId.slice("wrun_".length)}_eve`);
    stats.filteredChunks += Math.max(0, chunks.length - replay.length);
    if (!encrypted) {
      stats.takeoverMarkers += chunks.filter(
        (chunk) => chunk[0] === 0x4d && chunk[1] === 0x20,
      ).length;
    }
  }
  const leaked = sim.rawBytes().some((bytes) => Buffer.from(bytes).includes(Buffer.from(secret)));
  if (encrypted && leaked) violations.push("plaintext secret leaked into the encrypted World");
  if (!encrypted && !leaked && tracked.length > 0)
    violations.push("plaintext audit found no secret (audit broken)");

  return { seed, trace, violations };
}

const DST_PARTS: readonly (readonly number[])[] = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7],
  [8, 9],
];

const ALL_BATCHES: readonly number[] = Array.from({ length: BATCHES }, (_, index) => index);

export function describeWorldActorDst(part: number, dstSeedsEnv: string | undefined): void {
  const onlySeed = process.env.DST_SEED === undefined ? undefined : Number(process.env.DST_SEED);
  if (part === 0 && onlySeed !== undefined) {
    it(`replays seed ${onlySeed}`, async () => {
      const result = await runSeed(onlySeed, emptyStats(), true);
      console.log(result.trace.join("\n"));
      expect(result.violations).toEqual([]);
    }, 600_000);
  }
  const fullRun = dstSeedsEnv !== undefined;
  const freshSeedCount = Number(dstSeedsEnv ?? DEFAULT_SEEDS);
  const batches = fullRun && part === 0 ? ALL_BATCHES : (DST_PARTS[part] ?? []);
  const perBatch = Math.ceil(freshSeedCount / BATCHES);
  const seedCount = batches.reduce((total, batch) => {
    const first = batch * perBatch;
    return total + Math.max(0, Math.min(perBatch, freshSeedCount - first));
  }, 0);
  const skipped = onlySeed !== undefined || (fullRun && part !== 0);
  const label =
    fullRun && part === 0
      ? `WorldActor SimulatedWorld DST (${seedCount} seeds)`
      : `WorldActor SimulatedWorld DST part ${part + 1} (${seedCount} seeds)`;
  describe.skipIf(skipped)(label, () => {
    const stats = emptyStats();
    const failures: Seed[] = [];
    for (const batch of batches) {
      const first = batch * perBatch;
      const count = Math.max(0, Math.min(perBatch, freshSeedCount - first));
      if (count === 0) continue;
      it(`seeds ${first}..${first + count - 1}`, async () => {
        for (let offset = 0; offset < count; offset += 1) {
          const result = await runSeed(
            FRESH_SEED_BASE + first + offset,
            stats,
            process.env.DST_VERBOSE === "1",
          );
          if (result.violations.length > 0) failures.push(result);
        }
        expect(
          failures.map((failure) => ({
            seed: failure.seed,
            trace: failure.trace.slice(-60),
            violations: failure.violations.slice(0, 5),
          })),
        ).toEqual([]);
      }, 600_000);
    }
    it("reports chaos coverage", () => {
      process.stdout.write(`WORLD_ACTOR_DST_STATS=${JSON.stringify(stats)}\n`);
      expect(stats.seeds).toBe(seedCount);
      if (part > 1) return;
      expect(stats.kills).toBeGreaterThan(0);
      expect(stats.steals).toBeGreaterThan(0);
      expect(stats.cutoffs).toBeGreaterThan(0);
      expect(stats.supersededWrites).toBeGreaterThan(0);
      expect(stats.liveDeltas).toBeGreaterThan(0);
      expect(stats.seekedReads).toBeGreaterThan(0);
    });
  });
}
