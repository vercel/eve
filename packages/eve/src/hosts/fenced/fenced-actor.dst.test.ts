import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { contextStorage } from "#context/container.js";
import { CapabilitiesKey } from "#context/keys.js";
import { createCoreSession, type CoreSessionHandle } from "#embed/core-session.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import type { ActorDeliverResult } from "#hosts/fenced/fenced-actor.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import {
  chunkStorageKey,
  isSessionLeaseActive,
  SESSION_KEY_PREFIX,
  sessionStorageKey,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createScriptedModel, type ScriptedTurn } from "#testing/scripted-model.js";
import {
  createStreamChecker,
  registerStreamContractChecker,
} from "#protocol/session-events/checker.js";
import { registerStreamLineChecker } from "#protocol/session-events/checker-hook.js";
import { isStoredLine, type StoredLine } from "#protocol/session-events/envelope.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { copyView, emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { defineTool } from "#tools/definition.js";

const LEASE_MS = 30_000;
const WORK_BUDGET = 1_000;
const REGRESSION_SEEDS: Readonly<Record<string, number>> = {
  "a commit that skips the lease fence": 20_261_214,
  "a delivery admitted twice": 20_261_209,
  "a memoized ctx.step that runs again": 20_261_208,
  "a failed commit that deletes live history chunks": 20_261_235,
  "a history chunk deleted one generation early": 20_261_207,
  "a caller left waiting after its drive failed": 20_261_221,
  "an acknowledged input dropped by another input's failure": 20_261_246,
  "a tool that runs although its start was never committed": 20_261_237,
};
const FRESH_SEED_BASE = 20_261_207;
const DEFAULT_FRESH_SEEDS = 100;
const BATCHES = 10;

const EXPECTED_FAILURE =
  /simulated (?:transient|ambiguous|worker crash)|Lost fenced actor lease|Failed to commit fenced actor state/;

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

type Mode = "approval" | "durable" | "nap" | "text" | "tool";
type HookPoint = "model" | "step" | "tool";
type ChaosAction = "cancel" | "crash" | "jump" | "steal" | "steer";

interface Chaos {
  readonly at: HookPoint;
  readonly action: ChaosAction;
  readonly awaited: boolean;
}

type Op =
  | {
      readonly kind: "send";
      readonly worker: 0 | 1;
      readonly mode: Mode;
      readonly detach: boolean;
      readonly chaos?: Chaos;
    }
  | { readonly kind: "retry"; readonly worker: 0 | 1 }
  | { readonly kind: "answer"; readonly worker: 0 | 1; readonly decision: "approve" | "deny" }
  | { readonly kind: "cancel"; readonly worker: 0 | 1; readonly detach: boolean }
  | { readonly kind: "wake"; readonly worker: 0 | 1; readonly advanceMs: number }
  | { readonly kind: "alarms"; readonly worker: 0 | 1; readonly advanceMs: number }
  | { readonly kind: "crash"; readonly worker: 0 | 1 }
  | { readonly kind: "history"; readonly worker: 0 | 1 }
  | { readonly kind: "deletes" };

interface FaultRates {
  readonly ambiguous: number;
  readonly cas: number;
  readonly delayDelete: number;
  readonly delete: number;
  readonly get: number;
  readonly list: number;
}

const FAULT_PROFILES: readonly FaultRates[] = [
  { ambiguous: 0.03, cas: 0.02, delayDelete: 0.3, delete: 0.02, get: 0.01, list: 0.05 },
  { ambiguous: 0.1, cas: 0.05, delayDelete: 0.6, delete: 0.1, get: 0.03, list: 0.15 },
  { ambiguous: 0.25, cas: 0.1, delayDelete: 0.9, delete: 0.25, get: 0.06, list: 0.3 },
];

function generateWorkload(rng: Rng): Op[] {
  const worker = () => rng.pick([0, 1] as const);
  const ops: Op[] = [];
  const length = rng.int(5, 9);
  for (let index = 0; index < length; index += 1) {
    const roll = rng.next();
    if (index === 0 || roll < 0.42) {
      const mode = rng.pick(["text", "tool", "approval", "durable", "durable", "nap"] as const);
      const at = rng.pick(
        mode === "durable"
          ? (["model", "step", "step"] as const)
          : mode === "tool"
            ? (["model", "tool"] as const)
            : (["model"] as const),
      );
      ops.push({
        ...(rng.bool(0.55) && {
          chaos: {
            action: rng.pick(["steal", "steal", "crash", "jump", "cancel", "steer"] as const),
            at,
            awaited: rng.bool(0.5),
          },
        }),
        detach: rng.bool(0.3),
        kind: "send",
        mode,
        worker: worker(),
      });
    } else if (roll < 0.52) ops.push({ kind: "retry", worker: worker() });
    else if (roll < 0.66)
      ops.push({
        decision: rng.pick(["approve", "approve", "deny"] as const),
        kind: "answer",
        worker: worker(),
      });
    else if (roll < 0.72) ops.push({ detach: rng.bool(0.5), kind: "cancel", worker: worker() });
    else if (roll < 0.82)
      ops.push({
        advanceMs: rng.pick([500, 2_500, LEASE_MS + 1] as const),
        kind: "wake",
        worker: worker(),
      });
    else if (roll < 0.9)
      ops.push({
        advanceMs: rng.pick([2_500, LEASE_MS + 1] as const),
        kind: "alarms",
        worker: worker(),
      });
    else if (roll < 0.94) ops.push({ kind: "crash", worker: worker() });
    else if (roll < 0.97) ops.push({ kind: "history", worker: worker() });
    else ops.push({ kind: "deletes" });
  }
  return ops;
}

const TOOL_OF: Readonly<Record<Exclude<Mode, "text">, string>> = {
  approval: "deploy",
  durable: "poll_job",
  nap: "nap",
  tool: "read_status",
};

function scriptedReply(options: LanguageModelV4CallOptions): ScriptedTurn {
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
  if (command === undefined) return "Nothing to do.";
  const { mode, serial } = command;
  const since = options.prompt.slice(commandAt + 1);
  const answered = since.some(
    (message) =>
      message.role === "tool" &&
      message.content.some(
        (part) => part.type === "tool-result" && part.toolCallId.startsWith(`${mode}-${serial}.`),
      ),
  );
  if (mode === "text" || answered) return `Done ${mode}-${serial}.`;
  const attempt = `${serial}.${since.length}`;
  return {
    toolCall: { id: `${mode}-${attempt}`, input: { subject: `s${attempt}` }, name: TOOL_OF[mode] },
  };
}

type Line = StoredLine;

interface Worker {
  readonly name: string;
  readonly simulation: Simulation;
  readonly capabilities: { readonly requestInput: true };
  dead: boolean;
  session: CoreSessionHandle;
}

interface Tracked {
  readonly label: string;
  settled: boolean;
  error?: string;
  result?: ActorDeliverResult | undefined;
}

interface Stats {
  ambiguousCommits: number;
  transientFaults: number;
  delayedDeletes: number;
  steals: number;
  crashes: number;
  leaseLosses: number;
  duplicateDeliveries: number;
  stepRuns: number;
  stepRerunsBeforeCommit: number;
  committedReceipts: number;
  settledTurns: number;
  committedRecords: number;
  cancellations: number;
  historyReads: number;
  toolRuns: number;
  outboxCrashes: number;
  outboxSteals: number;
  outboxAmbiguous: number;
  outboxTransient: number;
}

const emptyStats = (): Stats => ({
  ambiguousCommits: 0,
  cancellations: 0,
  committedReceipts: 0,
  committedRecords: 0,
  crashes: 0,
  delayedDeletes: 0,
  duplicateDeliveries: 0,
  historyReads: 0,
  leaseLosses: 0,
  outboxAmbiguous: 0,
  outboxCrashes: 0,
  outboxSteals: 0,
  outboxTransient: 0,
  settledTurns: 0,
  steals: 0,
  stepRerunsBeforeCommit: 0,
  stepRuns: 0,
  toolRuns: 0,
  transientFaults: 0,
});

interface Simulation {
  readonly seed: number;
  readonly sessionId: string;
  readonly ops: readonly Op[];
  readonly violations: string[];
  readonly trace: string[];
  readonly stats: Stats;
  readonly tape: {
    readonly slice: object;
    readonly worker: Worker;
    readonly position: number;
    readonly line: Line;
  }[];
  readonly committed: { readonly position: number; readonly line: Line }[];
  readonly tracked: Tracked[];
  committedPosition: number;
  clock: number;
}

const workerOf = new WeakMap<object, Worker>();

function tapeFoldedLine(_view: unknown, line: Line, position: number): void {
  const slice = contextStorage.getStore();
  const capabilities = slice?.get(CapabilitiesKey);
  const worker = capabilities === undefined ? undefined : workerOf.get(capabilities);
  if (slice !== undefined && worker !== undefined && "facts" in line)
    worker.simulation.tape.push({ line, position, slice, worker });
}

function receiptsIn(value: unknown, into: Set<string>): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, inner] of Object.entries(value)) {
    if (key === "ticket" && typeof inner === "string") {
      into.add(inner);
    } else if (key === "completedSteps" && inner !== null && typeof inner === "object") {
      for (const step of Object.keys(inner)) into.add(step);
    } else receiptsIn(inner, into);
  }
}

function createSimulatedStorage(
  simulation: Simulation,
  rng: Rng,
  rates: FaultRates,
  cut: (worker: Worker, action: "crash" | "steal") => Promise<void>,
) {
  const base = createMemoryStorage();
  const linePrefix = `lines:${simulation.sessionId}/`;
  const outboxRng = mulberry32(simulation.seed ^ 0x73ae2171);
  let outboxFaultSpent = false;
  let failLineOf: Worker | undefined;
  const mirror = new Map<string, string>();
  const receipts = new Set<string>();
  const parkedDeletes: string[] = [];
  const recordKey = sessionStorageKey(simulation.sessionId);
  let healed = false;
  let history: readonly string[] = [];
  let work = 0;

  const spend = (): void => {
    work += 1;
    if (work === WORK_BUDGET)
      simulation.violations.push(`the session never came to rest within ${WORK_BUDGET} operations`);
    if (work >= WORK_BUDGET) throw new Error("simulated work budget exhausted");
  };

  const kindOf = (key: string) =>
    key.startsWith(SESSION_KEY_PREFIX) ? "record" : key.startsWith(linePrefix) ? "line" : "chunk";
  const record = (): SessionRecord | undefined => {
    const raw = mirror.get(recordKey);
    return raw === undefined ? undefined : (JSON.parse(raw) as SessionRecord);
  };
  const trip = (op: "cas" | "delete" | "get" | "list", key: string): void => {
    if (healed || !rng.bool(rates[op])) return;
    simulation.stats.transientFaults += 1;
    simulation.trace.push(`${op} ${kindOf(key)} transient`);
    throw new Error(`simulated transient ${op} failure`);
  };

  const readHistory = (where: string): readonly string[] | undefined => {
    const messages: string[] = [];
    for (const chunkId of record()?.historyChunkIds ?? []) {
      const chunk = mirror.get(chunkStorageKey(chunkId));
      if (chunk === undefined) {
        simulation.violations.push(`${where}: Missing history chunk "${chunkId}"`);
        return undefined;
      }
      for (const message of JSON.parse(chunk) as unknown[]) messages.push(JSON.stringify(message));
    }
    return messages;
  };

  const observeRecord = (value: string, worker: Worker): void => {
    const committed = JSON.parse(value) as SessionRecord;
    simulation.stats.committedRecords += 1;
    const before = receipts.size;
    receiptsIn(committed.state, receipts);
    simulation.stats.committedReceipts += receipts.size - before;
    const { position } = storedProjection(committed.state).view;
    if (position < simulation.committedPosition) {
      simulation.violations.push(
        `the committed stream moved back from ${simulation.committedPosition} to ${position}`,
      );
    } else if (position > simulation.committedPosition) {
      const folded = simulation.tape.filter(
        (entry) =>
          entry.worker === worker &&
          entry.position >= simulation.committedPosition &&
          entry.position < position,
      );
      const slice = folded.findLast((entry) => entry.position === position - 1)?.slice;
      if (slice === undefined)
        simulation.violations.push(`a commit advanced to ${position} without folding a line`);
      for (const entry of folded) {
        if (entry.slice === slice) simulation.committed.push(entry);
      }
      simulation.committedPosition = position;
    }
    const next = readHistory("commit");
    if (next === undefined) return;
    if (history.some((message, index) => next[index] !== message))
      simulation.violations.push(
        `a commit rewrote committed history (${history.length} -> ${next.length} messages)`,
      );
    history = next;
  };

  const remove = async (key: string): Promise<void> => {
    const current = record();
    if (current?.historyChunkIds.some((chunkId) => chunkStorageKey(chunkId) === key) === true)
      simulation.violations.push(`deleted the live history chunk "${key}"`);
    if (current?.retiredChunkIds?.some((chunkId) => chunkStorageKey(chunkId) === key) === true)
      simulation.violations.push(`deleted the history chunk "${key}" one generation early`);
    mirror.delete(key);
    await base.delete(key);
  };

  const connect = (worker: Worker): SessionStorage => {
    const alive = (): void => {
      if (worker.dead) throw new Error("simulated worker crash");
      spend();
    };
    return {
      async cas(key, expectedVersion, value) {
        alive();
        if (!healed && worker === failLineOf && key.startsWith(linePrefix)) {
          failLineOf = undefined;
          simulation.stats.outboxTransient += 1;
          simulation.trace.push("outbox line transient");
          throw new Error("simulated transient outbox CAS failure");
        }
        trip("cas", key);
        const result = await base.cas(key, expectedVersion, value);
        if (!result.ok) return result;
        mirror.set(key, value);
        if (key === recordKey) {
          const previousPosition = simulation.committedPosition;
          observeRecord(value, worker);
          if (
            !healed &&
            !outboxFaultSpent &&
            !worker.dead &&
            simulation.committedPosition > previousPosition &&
            outboxRng.bool(0.4)
          ) {
            outboxFaultSpent = true;
            const action = outboxRng.pick(["ambiguous", "crash", "steal", "transient"] as const);
            simulation.trace.push(`outbox ${action} after record CAS`);
            if (action === "ambiguous") {
              simulation.stats.outboxAmbiguous += 1;
              throw new Error("simulated ambiguous outbox record CAS");
            }
            if (action === "transient") failLineOf = worker;
            else await cut(worker, action);
          }
        }
        if (!healed && rng.bool(rates.ambiguous)) {
          simulation.stats.ambiguousCommits += 1;
          simulation.trace.push(`cas ${kindOf(key)} ambiguous`);
          throw new Error("simulated ambiguous CAS transport drop");
        }
        simulation.trace.push(`cas ${kindOf(key)} ok`);
        return result;
      },
      async delete(key) {
        alive();
        trip("delete", key);
        if (!healed && rng.bool(rates.delayDelete)) {
          simulation.stats.delayedDeletes += 1;
          simulation.trace.push("delete delayed");
          parkedDeletes.push(key);
          return;
        }
        simulation.trace.push("delete ok");
        await remove(key);
      },
      async get(key) {
        alive();
        trip("get", key);
        return await base.get(key);
      },
      async list(prefix) {
        alive();
        trip("list", prefix);
        return await base.list(prefix);
      },
    };
  };

  return {
    connect,
    heal: () => (healed = true),
    readHistory,
    receipts,
    record,
    spend,
    async releaseDeletes(): Promise<void> {
      while (parkedDeletes.length > 0) {
        const [key] = parkedDeletes.splice(rng.int(0, parkedDeletes.length - 1), 1);
        simulation.trace.push("delete released");
        await remove(key!);
      }
    },
  };
}

async function checkStoredLines(simulation: Simulation, storage: SessionStorage): Promise<void> {
  const { committed, sessionId, violations } = simulation;
  const store = createStoredLineStore(storage);
  const haveStream = await store.has(sessionId);
  const tail = haveStream ? await store.tail(sessionId) : -1;
  const prefix = `lines:${sessionId}/c/`;
  const keys = [...(await storage.list(prefix))].sort();
  if (
    keys.length !== tail + 1 ||
    keys.some((key, seq) => key !== `${prefix}${String(seq).padStart(12, "0")}`)
  ) {
    violations.push(`stored stream has ${keys.length} keys with gaps, extras, or duplicates`);
  }
  if (!haveStream) {
    if (committed.length > 0) {
      violations.push(`stored stream missing for ${committed.length} committed lines`);
    }
    return;
  }

  const checker = createStreamChecker();
  const decoder = new TextDecoder();
  let seq = 0;
  let factSeq = 0;
  for await (const chunk of store.readable(sessionId)) {
    const line: unknown = JSON.parse(decoder.decode(chunk));
    if (!isStoredLine(line)) {
      violations.push(`stored line ${seq} is not a valid StoredLine`);
    } else {
      if ("facts" in line) {
        const expected = committed[factSeq]?.line;
        if (
          !(expected && "facts" in expected) ||
          JSON.stringify(line.facts) !== JSON.stringify(expected.facts)
        ) {
          violations.push(`stored fact line ${factSeq} (at ${seq}) does not match committed facts`);
        }
        factSeq += 1;
      } else {
        violations.push(`stored line ${seq} is an ephemeral progress line`);
      }
      for (const violation of checker.check(line, seq))
        violations.push(`stored stream contract ${violation.rule} at ${seq}: ${violation.message}`);
    }
    seq += 1;
  }
  if (seq !== keys.length) violations.push(`read ${seq} of ${keys.length} stored lines`);
  if (factSeq !== committed.length)
    violations.push(`read ${factSeq} of ${committed.length} committed fact lines`);
}

async function runSimulation(seed: number): Promise<Simulation> {
  const workload = mulberry32(seed);
  const simulation: Simulation = {
    clock: 1_000_000,
    committed: [],
    committedPosition: 0,
    ops: generateWorkload(workload),
    seed,
    sessionId: `dst-${seed}`,
    stats: emptyStats(),
    tape: [],
    trace: [],
    tracked: [],
    violations: [],
  };
  const { stats, violations, trace } = simulation;
  const storage = createSimulatedStorage(
    simulation,
    mulberry32(seed ^ 0x9e3779b9),
    workload.pick(FAULT_PROFILES),
    async (worker, action) => {
      const slot = workers.indexOf(worker);
      if (slot < 0) return;
      if (action === "crash") {
        stats.outboxCrashes += 1;
        crash(slot);
      } else {
        const previous = storage.record();
        const other = workers[slot === 0 ? 1 : 0]!;
        simulation.clock += LEASE_MS + 1;
        await rest(track(`${other.name}.wake() at outbox cut`, () => other.session.wake()));
        if (previous?.ownerId !== undefined && (storage.record()?.fence ?? 0) > previous.fence) {
          stats.outboxSteals += 1;
        }
      }
    },
  );
  const { tracked } = simulation;
  const hop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const rest = async (call: Promise<Tracked>): Promise<void> => {
    let settled = false;
    void call.then(() => (settled = true));
    for (let hops = 0; hops < 3 && !settled; hops += 1) await Promise.race([call, hop()]);
  };
  const stepRuns = new Map<string, number>();
  const toolRuns = new Map<string, number>();
  const acknowledged = new Set<string>();
  const armed: Chaos[] = [];
  let serial = 0;
  let workerCount = 0;
  let lastDelivery: { readonly deliveryId: string; readonly message: string } | undefined;

  const track = (
    label: string,
    run: () => Promise<ActorDeliverResult | undefined | void>,
  ): Promise<Tracked> => {
    const entry: Tracked = { label, settled: false };
    tracked.push(entry);
    return (async () => await run())().then(
      (result) => {
        trace.push(
          `${label} resolved${result ? ` ${result.status}${result.queuedOnly ? " queued" : ""}${result.duplicate ? " duplicate" : ""}${result.cancelled ? " cancelled" : ""}` : ""}`,
        );
        entry.settled = true;
        entry.result = result ?? undefined;
        return entry;
      },
      (error: unknown) => {
        entry.settled = true;
        entry.error = error instanceof Error ? error.message : String(error);
        trace.push(`${label} rejected: ${entry.error}`);
        if (/Lost fenced actor lease/.test(entry.error)) stats.leaseLosses += 1;
        if (/Missing history chunk/.test(entry.error) || !EXPECTED_FAILURE.test(entry.error))
          violations.push(`${label} failed unexpectedly: ${entry.error}`);
        return entry;
      },
    );
  };

  const deliver = (worker: Worker, deliveryId: string, message: string): Promise<Tracked> =>
    track(`${worker.name}.deliver(${deliveryId})`, async () => {
      const result = await worker.session.runtime.deliver(simulation.sessionId, {
        deliveries: [{ deliveryId, parts: [{ kind: "text", text: message }] }],
        message,
      });
      acknowledged.add(deliveryId);
      if (result.duplicate === true) stats.duplicateDeliveries += 1;
      return result;
    });

  const readLockFree = (worker: Worker): Promise<Tracked> => {
    stats.historyReads += 1;
    return track(`${worker.name}.history()`, async () => void (await worker.session.history()));
  };

  const workers: Worker[] = [];
  const chaos = async (worker: Worker, at: HookPoint): Promise<void> => {
    const index = armed.findIndex((entry) => entry.at === at);
    if (index < 0 || worker.dead) return;
    void readLockFree(worker);
    const [{ action, awaited }] = armed.splice(index, 1) as [Chaos];
    trace.push(`chaos ${action} at ${at} on ${worker.name}`);
    const slot = workers.indexOf(worker);
    const other = workers[slot === 0 ? 1 : 0]!;
    if (action === "crash") {
      crash(slot);
    } else if (action === "jump") {
      simulation.clock += LEASE_MS + 1;
    } else if (action === "cancel") {
      stats.cancellations += 1;
      void track(`${worker.name}.cancel() mid-${at}`, () => worker.session.cancel());
    } else if (action === "steer") {
      serial += 1;
      void deliver(worker, `d-${serial}`, `cmd:text:${serial}`);
    } else {
      simulation.clock += LEASE_MS + 1;
      stats.steals += 1;
      const stolen = track(`${other.name}.wake() steals mid-${at}`, () => other.session.wake());
      if (awaited) await rest(stolen);
    }
  };

  const openWorker = (): Worker => {
    workerCount += 1;
    const worker = {
      capabilities: { requestInput: true },
      dead: false,
      name: `worker-${workerCount}`,
      simulation,
    } as Worker;
    workerOf.set(worker.capabilities, worker);
    const ran = async (runs: Map<string, number>, key: string, at: HookPoint): Promise<string> => {
      if (worker.dead) throw new Error("simulated worker crash");
      const count = (runs.get(key) ?? 0) + 1;
      runs.set(key, count);
      await chaos(worker, at);
      return `${key}#${count}`;
    };
    const step = (key: string): Promise<string> => {
      if (!worker.dead && storage.receipts.has(key))
        violations.push(`ctx.step("${key}") ran again after its receipt was committed`);
      if (!worker.dead) stats.stepRuns += 1;
      if (!worker.dead && stepRuns.has(key)) stats.stepRerunsBeforeCommit += 1;
      return ran(stepRuns, key, "step");
    };
    worker.session = createCoreSession({
      agent: {
        instructions: "Deterministic simulation agent.",
        model: createScriptedModel(
          async (options) => {
            storage.spend();
            await chaos(worker, "model");
            return scriptedReply(options);
          },
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        name: "dst-agent",
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy a release.",
            execute: async (_input, ctx) => ({ deployed: await ran(toolRuns, ctx.callId, "tool") }),
            inputSchema: z.object({ subject: z.string() }),
          }),
          nap: defineResumableTool({
            description: "Pause durably.",
            inputSchema: z.object({ subject: z.string() }),
            onSteer: "keep",
            resume: () => ({ done: { rested: true } }),
            start: (_input, ctx) => ({ state: null, wait: { wakeAt: ctx.now() + 2_000 } }),
          }),
          poll_job: defineResumableTool<
            { readonly subject: string },
            { readonly subject: string; readonly ticket: string }
          >({
            description: "Poll a background job durably.",
            inputSchema: z.object({ subject: z.string() }),
            onSteer: "keep",
            resume: async ({ subject, ticket }) => ({
              done: { receipt: await step(`finish:${subject}`), ticket },
            }),
            start: async ({ subject }, ctx) => ({
              state: { subject, ticket: await step(`reserve:${subject}`) },
              wait: { wakeAt: ctx.now() + 1_500 },
            }),
          }),
          read_status: defineTool({
            description: "Read current status.",
            execute: async (_input, ctx) => ({ status: await ran(toolRuns, ctx.callId, "tool") }),
            inputSchema: z.object({ subject: z.string() }),
          }),
        },
      },
      capabilities: worker.capabilities,
      leaseMs: LEASE_MS,
      now: () => simulation.clock,
      sessionId: simulation.sessionId,
      storage: storage.connect(worker),
    });
    return worker;
  };

  function crash(slot: number): void {
    workers[slot]!.dead = true;
    stats.crashes += 1;
    workers[slot] = openWorker();
  }

  const openInteractionIds = (): string[] =>
    openRequests(storedProjection(storage.record()?.state).view).map(
      (request) => request.interactionId,
    );

  const answer = (worker: Worker, interactionId: string, optionId: string): Promise<Tracked> =>
    track(`${worker.name}.answer(${optionId})`, () =>
      worker.session.answer(interactionId, { optionId }),
    );

  const alarms = (worker: Worker): Promise<Tracked> =>
    track(`${worker.name}.scanDueAlarms()`, async () => {
      for (const due of await worker.session.scanDueAlarms()) {
        if (due === simulation.sessionId) await worker.session.wake();
      }
    });

  workers.push(openWorker(), openWorker());

  for (const op of simulation.ops) {
    const worker = "worker" in op ? workers[op.worker]! : workers[0]!;
    trace.push(`op ${JSON.stringify(op)}`);
    if (op.kind === "send") {
      serial += 1;
      lastDelivery = { deliveryId: `d-${serial}`, message: `cmd:${op.mode}:${serial}` };
      armed.length = 0;
      if (op.chaos !== undefined) armed.push(op.chaos);
      const sent = deliver(worker, lastDelivery.deliveryId, lastDelivery.message);
      if (!op.detach) await rest(sent);
    } else if (op.kind === "retry") {
      if (lastDelivery !== undefined)
        await rest(deliver(worker, lastDelivery.deliveryId, lastDelivery.message));
    } else if (op.kind === "answer") {
      const [interactionId] = openInteractionIds();
      if (interactionId !== undefined) await rest(answer(worker, interactionId, op.decision));
    } else if (op.kind === "cancel") {
      stats.cancellations += 1;
      const cancelled = track(`${worker.name}.cancel()`, () => worker.session.cancel());
      if (!op.detach) await rest(cancelled);
    } else if (op.kind === "wake") {
      simulation.clock += op.advanceMs;
      await rest(track(`${worker.name}.wake()`, () => worker.session.wake()));
    } else if (op.kind === "alarms") {
      simulation.clock += op.advanceMs;
      await rest(alarms(worker));
    } else if (op.kind === "crash") {
      crash(op.worker);
    } else if (op.kind === "history") {
      void readLockFree(worker);
    } else {
      await storage.releaseDeletes();
    }
    storage.readHistory(`after ${op.kind}`);
  }

  storage.heal();
  armed.length = 0;
  await storage.releaseDeletes();

  const quiet = async (): Promise<void> => {
    for (let hops = 0; hops < 3; hops += 1) await hop();
  };
  const stranded = (): string | undefined => {
    const record = storage.record();
    if (record === undefined) return undefined;
    if (record.pendingInputs.length > 0) return `${record.pendingInputs.length} pending inputs`;
    if (record.hasRunnableWork === true) return "runnable work";
    if (record.wakeAt !== undefined) return `an alarm at ${record.wakeAt}`;
    if (isSessionLeaseActive(record, simulation.clock)) return `a lease held by ${record.ownerId}`;
    if (openInteractionIds().length > 0) return "an unanswered request";
    const turnId = activeTurnIdOf(storedProjection(record.state));
    return turnId === undefined ? undefined : `the open turn ${turnId}`;
  };

  const healer = openWorker();
  await quiet();
  for (let round = 0; round < 24 && stranded() !== undefined; round += 1) {
    simulation.clock += LEASE_MS + 5_000;
    const before = tracked.length;
    await rest(alarms(healer));
    for (const interactionId of openInteractionIds())
      await rest(answer(healer, interactionId, "approve"));
    await quiet();
    for (const entry of tracked.slice(before)) {
      if (entry.error !== undefined && !/Lost fenced actor lease/.test(entry.error))
        violations.push(`${entry.label} failed after faults healed: ${entry.error}`);
    }
  }
  await quiet();
  await storage.releaseDeletes();

  const left = stranded();
  if (left !== undefined) violations.push(`the healed session is stranded with ${left}`);
  for (const entry of tracked) {
    if (!entry.settled) violations.push(`${entry.label} never settled`);
  }

  try {
    await healer.session.history();
  } catch (error) {
    violations.push(`history() threw: ${error instanceof Error ? error.message : String(error)}`);
  }

  await checkStoredLines(simulation, storage.connect(healer));

  const { committed } = simulation;
  const scratch = createStreamChecker();
  for (const { line, position } of committed) {
    for (const violation of scratch.check(line, position))
      violations.push(`stream contract ${violation.rule} at ${position}: ${violation.message}`);
  }
  const splitAt = Math.floor(committed.length / 2);
  const prefix = emptySessionView();
  for (const { line, position } of committed.slice(0, splitAt)) {
    if ("facts" in line) foldLine(prefix, line, position);
  }
  const resumed = createStreamChecker({ seed: copyView(prefix) });
  for (const { line, position } of committed.slice(splitAt)) {
    for (const violation of resumed.check(line, position))
      violations.push(
        `chunked stream contract ${violation.rule} at ${position}: ${violation.message}`,
      );
  }

  const consumed = new Map<string, number>();
  const settledDeliveries = new Map<string, number>();
  const turnOf = new Map<string, string>();
  const settledTurns = new Set<string>();
  for (const { line } of committed) {
    if (!("facts" in line)) continue;
    for (const fact of line.facts as readonly {
      readonly type: string;
      readonly data: { readonly deliveryId?: string; readonly turnId?: string };
    }[]) {
      const { deliveryId, turnId } = fact.data;
      if (fact.type === "delivery.consumed" && deliveryId !== undefined) {
        consumed.set(deliveryId, (consumed.get(deliveryId) ?? 0) + 1);
        if (turnId !== undefined) turnOf.set(deliveryId, turnId);
      }
      if (fact.type === "delivery.settled" && deliveryId !== undefined)
        settledDeliveries.set(deliveryId, (settledDeliveries.get(deliveryId) ?? 0) + 1);
      if (fact.type === "turn.settled" && turnId !== undefined) settledTurns.add(turnId);
    }
  }
  stats.settledTurns = settledTurns.size;
  for (const [deliveryId, count] of consumed) {
    if (count > 1) violations.push(`delivery ${deliveryId} was consumed ${count} times`);
    const turnId = turnOf.get(deliveryId);
    if (turnId !== undefined && !settledTurns.has(turnId))
      violations.push(`turn ${turnId} of delivery ${deliveryId} never settled`);
  }
  for (const deliveryId of acknowledged) {
    const settlements = settledDeliveries.get(deliveryId) ?? 0;
    if (settlements !== 1)
      violations.push(`acknowledged delivery ${deliveryId} settled ${settlements} times`);
  }
  const messages = storage.readHistory("final") ?? [];
  for (let sent = 1; sent <= serial; sent += 1) {
    const copies = messages.filter(
      (message) =>
        message.includes('"role":"user"') && new RegExp(`cmd:\\w+:${sent}"`).test(message),
    ).length;
    if (copies > 1) violations.push(`message ${sent} entered history ${copies} times`);
  }
  for (const [key, count] of toolRuns) {
    if (count > 1) violations.push(`tool call ${key} executed ${count} times`);
  }
  stats.toolRuns = toolRuns.size;

  return simulation;
}

function describeFailure(simulation: Simulation): string {
  return [
    `DST seed ${simulation.seed} broke ${simulation.violations.length} invariant(s); replay with DST_SEED=${simulation.seed}`,
    ...simulation.violations.slice(0, 8).map((violation) => `  - ${violation}`),
    `ops: ${JSON.stringify(simulation.ops)}`,
    `calls: ${simulation.tracked.map((entry) => `${entry.label} -> ${entry.error ?? (entry.settled ? (entry.result?.status ?? "done") : "pending")}`).join(" | ")}`,
    `trace tail: ${simulation.trace.slice(-80).join(" | ")}`,
  ].join("\n");
}

const replaySeed = process.env.DST_SEED;
const freshSeeds = Number(process.env.DST_SEEDS ?? DEFAULT_FRESH_SEEDS);
const freshBase = Number(process.env.DST_SEED_BASE ?? FRESH_SEED_BASE);
const seeds =
  replaySeed === undefined
    ? [
        ...new Set([
          ...Object.values(REGRESSION_SEEDS),
          ...Array.from({ length: freshSeeds }, (_, index) => freshBase + index),
        ]),
      ]
    : [Number(replaySeed)];
const batches = Array.from({ length: Math.min(BATCHES, seeds.length) }, (_, batch) =>
  seeds.filter((_, index) => index % BATCHES === batch),
);

describe("FencedActor deterministic simulation under storage faults, lease theft, and crashes", () => {
  const totals = emptyStats();

  beforeAll(() => registerStreamLineChecker(tapeFoldedLine));
  afterAll(() => registerStreamContractChecker());

  it.each(batches.map((batch, index) => [index + 1, batch] as const))(
    "holds every invariant on seed batch %i",
    async (_index, batch) => {
      for (const seed of batch) {
        const simulation = await runSimulation(seed);
        expect(simulation.violations, describeFailure(simulation)).toEqual([]);
        for (const key of Object.keys(totals) as (keyof Stats)[])
          totals[key] += simulation.stats[key];
      }
    },
    60_000,
  );

  it("exercised every fault and recovery path it claims to cover", () => {
    if (process.env.DST_SEEDS !== undefined)
      process.stderr.write(`DST coverage over ${seeds.length} seeds: ${JSON.stringify(totals)}\n`);
    if (seeds.length < DEFAULT_FRESH_SEEDS) return;
    for (const [path, count] of Object.entries(totals))
      expect(count, `${path} across ${seeds.length} seeds`).toBeGreaterThan(0);
  });

  it("replays a seed to the same storage trace", async () => {
    for (const seed of seeds.slice(0, 5)) {
      const first = await runSimulation(seed);
      const second = await runSimulation(seed);
      expect(second.trace, `seed ${seed}`).toEqual(first.trace);
    }
  });
});
