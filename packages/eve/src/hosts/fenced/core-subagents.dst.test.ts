import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, type CoreSessionHandle } from "#embed/core-session.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const DEFAULT_SEEDS = 30;
const BASE_SEED = 20_261_700;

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

type Op =
  | { readonly kind: "sync"; readonly worker: 0 | 1 }
  | { readonly kind: "hitl"; readonly worker: 0 | 1 }
  | { readonly kind: "bg"; readonly worker: 0 | 1 }
  | { readonly kind: "nested"; readonly worker: 0 | 1 }
  | { readonly kind: "answer"; readonly worker: 0 | 1; readonly decision: "approve" | "deny" }
  | { readonly kind: "cancel"; readonly worker: 0 | 1 }
  | { readonly kind: "wake"; readonly worker: 0 | 1; readonly advanceMs: number };

const EXPECTED_FAULT =
  /simulated (?:transient|ambiguous) storage fault|Lost fenced actor lease|Failed to commit fenced actor state/;

function generateOps(rng: Rng): Op[] {
  const worker = () => rng.pick([0, 1] as const);
  const length = rng.int(4, 7);
  const ops: Op[] = [];
  for (let i = 0; i < length; i += 1) {
    const roll = rng.next();
    if (roll < 0.24) ops.push({ kind: "sync", worker: worker() });
    else if (roll < 0.46) ops.push({ kind: "hitl", worker: worker() });
    else if (roll < 0.62) ops.push({ kind: "bg", worker: worker() });
    else if (roll < 0.74) ops.push({ kind: "nested", worker: worker() });
    else if (roll < 0.88)
      ops.push({
        decision: rng.pick(["approve", "deny"] as const),
        kind: "answer",
        worker: worker(),
      });
    else if (roll < 0.94) ops.push({ kind: "cancel", worker: worker() });
    else
      ops.push({ advanceMs: rng.pick([1_000, 35_000] as const), kind: "wake", worker: worker() });
  }
  return ops;
}

function createFaultedStorage(rng: Rng, trace: string[]) {
  const base = createMemoryStorage();
  let healed = false;
  const storage: SessionStorage = {
    async cas(key, expectedVersion, value) {
      if (!healed && rng.bool(0.06)) {
        trace.push(`fault:cas-pre:${key.slice(0, 18)}`);
        throw new Error("simulated transient storage fault");
      }
      const result = await base.cas(key, expectedVersion, value);
      if (!healed && result.ok && rng.bool(0.04)) {
        trace.push(`fault:cas-ambiguous:${key.slice(0, 18)}`);
        throw new Error("simulated ambiguous storage fault");
      }
      return result;
    },
    async delete(key) {
      if (!healed && rng.bool(0.04)) {
        trace.push(`fault:del:${key.slice(0, 18)}`);
        throw new Error("simulated transient storage fault");
      }
      await base.delete(key);
    },
    async deletePrefix(prefix) {
      await base.deletePrefix?.(prefix);
    },
    async get(key) {
      if (!healed && rng.bool(0.03)) {
        trace.push(`fault:get:${key.slice(0, 18)}`);
        throw new Error("simulated transient storage fault");
      }
      return await base.get(key);
    },
    async list(prefix) {
      if (!healed && rng.bool(0.05)) {
        trace.push(`fault:list:${prefix.slice(0, 18)}`);
        throw new Error("simulated transient storage fault");
      }
      return await base.list(prefix);
    },
  };
  return {
    base,
    heal: () => {
      healed = true;
    },
    storage,
  };
}

function matchLatestUser(
  prompt: readonly { readonly role: string; readonly content: unknown }[],
  pattern: RegExp,
): RegExpExecArray | null {
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    const message = prompt[i]!;
    if (message.role !== "user") continue;
    const match = pattern.exec(JSON.stringify(message.content));
    if (match !== null) return match;
  }
  return null;
}

function hasToolResult(
  prompt: readonly { readonly role: string; readonly content: unknown }[],
  callId: string,
  toolName?: string,
): boolean {
  return prompt.some(
    (message) =>
      message.role === "tool" &&
      Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          typeof part === "object" &&
          part !== null &&
          (("toolCallId" in part &&
            typeof part.toolCallId === "string" &&
            part.toolCallId.startsWith(callId)) ||
            (toolName !== undefined && "toolName" in part && part.toolName === toolName)),
      ),
  );
}

async function verifyStoredStreams(storage: SessionStorage, violations: string[]): Promise<number> {
  const keys = await storage.list("lines:");
  const sessionIds = new Set<string>();
  for (const key of keys) {
    const match = /^lines:([^/]+)\//.exec(key);
    if (match?.[1] !== undefined) sessionIds.add(match[1]);
  }
  const store = createStoredLineStore(storage);
  const decoder = new TextDecoder();
  for (const sessionId of sessionIds) {
    const checker = createStreamChecker();
    let seq = 0;
    for await (const chunk of store.readable(sessionId)) {
      const line: unknown = JSON.parse(decoder.decode(chunk));
      if (!isStoredLine(line)) {
        violations.push(`session ${sessionId} line ${seq} invalid`);
      } else {
        for (const v of checker.check(line, seq)) {
          violations.push(
            `session ${sessionId} stream violation ${v.rule} at ${seq}: ${v.message}`,
          );
        }
      }
      seq += 1;
    }
    const prefix = `lines:${sessionId}/c/`;
    const chunkKeys = [...(await storage.list(prefix))].sort();
    for (let i = 0; i < chunkKeys.length; i += 1) {
      if (chunkKeys[i] !== `${prefix}${String(i).padStart(12, "0")}`) {
        violations.push(`session ${sessionId} stream chunk gap at index ${i}`);
      }
    }
    if (seq !== chunkKeys.length) {
      violations.push(`session ${sessionId} read ${seq} of ${chunkKeys.length} stored lines`);
    }
  }
  return sessionIds.size;
}

async function runSeed(seed: number) {
  const rng = mulberry32(seed);
  const ops = generateOps(rng);
  const trace: string[] = [];
  const violations: string[] = [];
  const faulted = createFaultedStorage(rng, trace);
  const toolCounts = new Map<string, number>();
  let clock = 10_000;
  let serial = 0;

  const makeWorker = (): CoreSessionHandle => {
    const workerModel = createScriptedModel((opts) => {
      const match = matchLatestUser(opts.prompt, /work:(\d+)/);
      const id = match?.[1] ?? "0";
      const callId = `work-call-${id}`;
      if (!hasToolResult(opts.prompt, callId)) {
        return {
          toolCall: { id: callId, input: { id }, name: "do_work" },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { text: `worker-done:${id}`, usage: { inputTokens: 10, outputTokens: 5 } };
    }).model;

    const approverModel = createScriptedModel((opts) => {
      const match = matchLatestUser(opts.prompt, /ship:(\d+)/);
      const id = match?.[1] ?? "0";
      const callId = `ship-call-${id}`;
      if (!hasToolResult(opts.prompt, callId)) {
        return {
          toolCall: { id: callId, input: { id }, name: "ship_release" },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { text: `approver-done:${id}`, usage: { inputTokens: 10, outputTokens: 5 } };
    }).model;

    const leadModel = createScriptedModel((opts) => {
      const match = matchLatestUser(opts.prompt, /nested:(\d+)/);
      const id = match?.[1] ?? "0";
      const callId = `lead-sub-${id}`;
      if (!hasToolResult(opts.prompt, callId)) {
        return {
          toolCall: {
            id: callId,
            input: { prompt: `work:${id}`, target: "worker" },
            name: "agent",
          },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { text: `lead-done:${id}`, usage: { inputTokens: 10, outputTokens: 5 } };
    }).model;

    const parentModel = createScriptedModel((opts) => {
      const match = matchLatestUser(opts.prompt, /cmd:(sync|hitl|bg|nested):(\d+)/);
      if (!match) return { text: "ok", usage: { inputTokens: 10, outputTokens: 5 } };
      const [, kind, id] = match;
      const subCallId = `sub-${kind}-${id}`;
      if (kind === "bg") {
        const waitCallId = `wait-${id}`;
        if (!hasToolResult(opts.prompt, subCallId)) {
          return {
            toolCall: {
              id: subCallId,
              input: { background: true, prompt: `work:${id}`, target: "worker" },
              name: "agent",
            },
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        if (!hasToolResult(opts.prompt, waitCallId)) {
          return {
            toolCall: { id: waitCallId, input: { taskId: subCallId }, name: "task_wait" },
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        return { text: `bg-done:${id}`, usage: { inputTokens: 10, outputTokens: 5 } };
      }
      const target = kind === "hitl" ? "approver" : kind === "nested" ? "lead" : "worker";
      const prompt =
        kind === "hitl" ? `ship:${id}` : kind === "nested" ? `nested:${id}` : `work:${id}`;
      if (!hasToolResult(opts.prompt, subCallId)) {
        return {
          toolCall: { id: subCallId, input: { prompt, target }, name: "agent" },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { text: `parent-done:${kind}:${id}`, usage: { inputTokens: 10, outputTokens: 5 } };
    }).model;

    return createCoreSession({
      agent: {
        instructions: "Parent coordinator.",
        model: parentModel,
        modelContextWindowTokens: 128_000,
        name: "parent",
        subagents: {
          approver: {
            description: "Ships with approval.",
            model: approverModel,
            modelContextWindowTokens: 128_000,
            tools: {
              ship_release: defineTool({
                approval: () => "user-approval",
                description: "Ship release.",
                execute: async ({ id }, ctx) => {
                  const key = `ship:${ctx.callId}`;
                  toolCounts.set(key, (toolCounts.get(key) ?? 0) + 1);
                  return { shipped: id };
                },
                inputSchema: z.object({ id: z.string() }),
              }),
            },
          },
          lead: {
            description: "Delegates to worker.",
            model: leadModel,
            modelContextWindowTokens: 128_000,
            subagents: {
              worker: {
                description: "Leaf worker.",
                model: workerModel,
                modelContextWindowTokens: 128_000,
                tools: {
                  do_work: defineTool({
                    description: "Do work.",
                    execute: async ({ id }, ctx) => {
                      const key = `grandchild:${ctx.callId}`;
                      toolCounts.set(key, (toolCounts.get(key) ?? 0) + 1);
                      return { worked: id };
                    },
                    inputSchema: z.object({ id: z.string() }),
                  }),
                },
              },
            },
          },
          worker: {
            description: "Runs work tool.",
            model: workerModel,
            modelContextWindowTokens: 128_000,
            tools: {
              do_work: defineTool({
                description: "Do work.",
                execute: async ({ id }, ctx) => {
                  const key = `worker:${ctx.callId}`;
                  toolCounts.set(key, (toolCounts.get(key) ?? 0) + 1);
                  return { worked: id };
                },
                inputSchema: z.object({ id: z.string() }),
              }),
            },
          },
        },
      },
      leaseMs: 30_000,
      now: () => clock,
      sessionId: "sub-dst-parent",
      storage: faulted.storage,
    });
  };

  const workers: [CoreSessionHandle, CoreSessionHandle] = [makeWorker(), makeWorker()];

  const runOp = async (label: string, fn: () => Promise<unknown>) => {
    trace.push(label);
    try {
      await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!EXPECTED_FAULT.test(message)) {
        violations.push(`${label} unexpected error: ${message}`);
      }
    }
  };

  for (const op of ops) {
    const w = workers[op.worker];
    if (op.kind === "sync" || op.kind === "hitl" || op.kind === "bg" || op.kind === "nested") {
      serial += 1;
      const msg = `cmd:${op.kind}:${serial}`;
      await runOp(`w${op.worker}:send:${msg}`, () => w.send(msg));
    } else if (op.kind === "answer") {
      await runOp(`w${op.worker}:answer:${op.decision}`, async () => {
        const open = await w.pending();
        if (open.length > 0) {
          await w.answer(open[0]!.interactionId, { optionId: op.decision });
        }
      });
    } else if (op.kind === "cancel") {
      await runOp(`w${op.worker}:cancel`, () => w.cancel());
    } else {
      clock += op.advanceMs;
      await runOp(`w${op.worker}:wake:${op.advanceMs}`, () => w.wake());
    }
  }

  faulted.heal();
  clock += 35_000;
  for (let round = 0; round < 6; round += 1) {
    const open = await workers[0].pending();
    if (open.length > 0) {
      await workers[0].answer(open[0]!.interactionId, { optionId: "approve" });
      continue;
    }
    const woke = await workers[0].wake();
    if (woke === undefined || woke.status === "idle") break;
  }

  const remaining = await workers[0].pending();
  if (remaining.length > 0) {
    violations.push(`still ${remaining.length} open interaction(s) after healing and draining`);
  }

  for (const [key, count] of toolCounts) {
    if (count > 1) violations.push(`tool ${key} executed ${count} times`);
  }

  const streamCount = await verifyStoredStreams(faulted.base, violations);
  return { ops, seed, streamCount, trace, violations };
}

const replaySeed = process.env.DST_SEED;
const seedCount = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const seedBase = Number(process.env.DST_SEED_BASE ?? BASE_SEED);
const seeds =
  replaySeed === undefined
    ? Array.from({ length: seedCount }, (_, index) => seedBase + index)
    : [Number(replaySeed)];

const BATCH_SIZE = 50;
const seedBatches: { readonly label: string; readonly batch: readonly number[] }[] = [];
for (let offset = 0; offset < seeds.length; offset += BATCH_SIZE) {
  const batch = seeds.slice(offset, offset + BATCH_SIZE);
  seedBatches.push({
    batch,
    label: `${batch[0]}..${batch.at(-1)} (${batch.length} seeds)`,
  });
}

describe("multi-actor core subagents DST under storage faults and relayed HITL", () => {
  it.each(seedBatches)(
    "preserves stream contracts, single-execution tools, and HITL relay cleanup across $label",
    async ({ batch }) => {
      let totalStreams = 0;
      for (const seed of batch) {
        const result = await runSeed(seed);
        expect(
          result.violations,
          `seed=${seed} failed (replay DST_SEED=${seed}):\n${result.violations.join("\n")}\nops=${JSON.stringify(result.ops)}`,
        ).toEqual([]);
        totalStreams += result.streamCount;
      }
      expect(totalStreams).toBeGreaterThan(batch.length);
    },
    60_000,
  );

  it("replays seeds deterministically", async () => {
    for (const seed of seeds.slice(0, 3)) {
      const first = await runSeed(seed);
      const second = await runSeed(seed);
      expect(second.trace, `seed ${seed}`).toEqual(first.trace);
    }
  });
});
