import { describe, expect, it, vi } from "vitest";

import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createStorageStrategy } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { SESSION_STREAM_LEASE_MS } from "#protocol/session-http.js";
import {
  createTranscriptBlockState,
  reduceTranscriptBlockEvents,
  type TranscriptBlockState,
  type TranscriptSessionEvent,
} from "#protocol/session-projection/transcript-blocks.js";
import { createScriptedModel } from "#testing/scripted-model.js";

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

function generateTranscriptStream(rng: Rng): TranscriptSessionEvent[] {
  const events: TranscriptSessionEvent[] = [];
  const turnIds = ["turn_0", "turn_1", "turn_2"];
  const runIds = ["run_0", "run_1", "run_2", "run_bg"];
  const callIds = ["call_a", "call_b", "call_c"];
  const partIds = ["part_t0", "part_r0", "part_t1"];
  const interactionIds = ["int_0", "int_1"];
  const changeIds = ["chg_0", "chg_1"];
  const length = rng.int(12, 28);

  const pickTurn = () => rng.pick(turnIds);
  const pickRun = () => rng.pick(runIds);
  const pickCall = () => rng.pick(callIds);

  for (let i = 0; i < length; i += 1) {
    const roll = rng.next();
    if (roll < 0.1) {
      const turnId = pickTurn();
      events.push({
        data: { cause: { deliveryId: `d_${i}` }, follows: null, turnId },
        type: "turn.started",
      } as TranscriptSessionEvent);
    } else if (roll < 0.16) {
      const turnId = pickTurn();
      const outcome = rng.pick(["completed", "failed", "cancelled"] as const);
      events.push({
        data: {
          ...(outcome === "failed" && { error: { code: "E_TURN", message: "boom" } }),
          outcome,
          turnId,
        },
        type: "turn.settled",
      } as TranscriptSessionEvent);
    } else if (roll < 0.28) {
      const runId = pickRun();
      const isIgnored = runId === "run_bg" || rng.bool(0.2);
      events.push({
        data: {
          owner: isIgnored ? { changeId: "chg_0" } : { turnId: pickTurn() },
          runId,
        },
        type: "model.requested",
      } as TranscriptSessionEvent);
    } else if (roll < 0.36) {
      const runId = pickRun();
      const outcome = rng.pick(["completed", "failed", "cancelled", "abandoned"] as const);
      events.push({
        data: { outcome, runId },
        type: "model.settled",
      } as TranscriptSessionEvent);
    } else if (roll < 0.46) {
      const kind = rng.pick(["text", "reasoning"] as const);
      const partId = rng.pick(partIds);
      const runId = rng.bool(0.75) ? pickRun() : undefined;
      events.push({
        data: { delta: rng.pick(["", "hel", "lo ", "world"]), kind, partId },
        ...(runId !== undefined && { scope: { runId, turnId: pickTurn() } }),
        type: "content.delta",
      } as TranscriptSessionEvent);
    } else if (roll < 0.54) {
      const kind = rng.pick(["text", "reasoning"] as const);
      const partId = rng.pick(partIds);
      const runId = rng.bool(0.75) ? pickRun() : undefined;
      events.push({
        data: {
          ...(rng.bool(0.25) && { interrupted: true }),
          kind,
          partId,
          phase: rng.pick(["narration", "final"] as const),
          ...(runId !== undefined && { runId }),
          value: `final-${i}`,
        },
        ...(runId !== undefined && { scope: { runId, turnId: pickTurn() } }),
        type: "content.completed",
      } as TranscriptSessionEvent);
    } else if (roll < 0.64) {
      const callId = pickCall();
      const runId = rng.bool(0.8) ? pickRun() : undefined;
      events.push({
        data: {
          callId,
          delta: rng.pick(["", '{"x":', "1}"]),
          kind: "tool",
          ...(rng.bool(0.8) && { name: rng.pick(["search", "fetch", "calc"]) }),
        },
        scope: { ...(runId !== undefined && { runId }), turnId: pickTurn() },
        type: "call.input",
      } as TranscriptSessionEvent);
    } else if (roll < 0.74) {
      const callId = pickCall();
      const ownerKind = rng.pick(["run", "call", "turn"] as const);
      const owner =
        ownerKind === "run"
          ? { runId: pickRun() }
          : ownerKind === "call"
            ? { callId: pickCall() }
            : { turnId: pickTurn() };
      events.push({
        data: {
          callId,
          capability: {
            ...(rng.bool(0.2) && { hidden: true }),
            kind: "tool",
            ...(rng.bool(0.3) && { label: `Label ${i}` }),
            name: rng.pick(["search", "fetch", "calc"]),
          },
          ...(rng.bool(0.8) && { input: { i } }),
          ...(rng.bool(0.15) && { inputError: { code: "BAD_IN", message: "bad" } }),
          owner,
        },
        scope: { turnId: pickTurn() },
        type: "call.requested",
      } as TranscriptSessionEvent);
    } else if (roll < 0.8) {
      events.push({
        data: {
          callId: pickCall(),
          ...(rng.bool(0.3) && { taskId: `task_${i}` }),
        },
        type: "call.started",
      } as TranscriptSessionEvent);
    } else if (roll < 0.86) {
      events.push({
        data: {
          callId: pickCall(),
          ...(rng.bool(0.3) && { label: `Prog ${i}` }),
          output: { pct: i },
        },
        type: "call.progress",
      } as TranscriptSessionEvent);
    } else if (roll < 0.92) {
      const outcome = rng.pick(["completed", "failed", "rejected", "interrupted"] as const);
      const useOutputOf = rng.bool(0.25);
      const callId = pickCall();
      const settledEvent: TranscriptSessionEvent = useOutputOf
        ? {
            data: {
              callId,
              ...(outcome === "failed" && { error: { code: "E_TOOL", message: "err" } }),
              outcome,
              outputOf: { callId: pickCall() },
              ...(outcome === "rejected" && { reason: "denied" }),
            },
            type: "call.settled",
          }
        : {
            data: {
              callId,
              ...(outcome === "failed" && { error: { code: "E_TOOL", message: "err" } }),
              outcome,
              output: { ok: i },
              ...(outcome === "rejected" && { reason: "denied" }),
            },
            type: "call.settled",
          };
      events.push(settledEvent);
    } else if (roll < 0.96) {
      const interactionId = rng.pick(interactionIds);
      if (rng.bool(0.5)) {
        events.push({
          data: {
            interactionId,
            request: { kind: "approval", prompt: "Allow?" },
            subject: rng.bool(0.5) ? { callId: pickCall() } : { turnId: pickTurn() },
          },
          scope: { turnId: pickTurn() },
          type: "interaction.opened",
        } as TranscriptSessionEvent);
      } else {
        events.push({
          data: {
            interactionId,
            outcome: rng.pick(["accepted", "declined", "withdrawn"] as const),
            response: { ok: true },
          },
          type: "interaction.settled",
        } as TranscriptSessionEvent);
      }
    } else {
      const changeId = rng.pick(changeIds);
      if (rng.bool(0.5)) {
        events.push({
          data: {
            changeId,
            kind: rng.pick(["compact", "clear"] as const),
            ...(rng.bool(0.5) && { turnId: pickTurn() }),
          },
          type: "context.started",
        } as TranscriptSessionEvent);
      } else {
        events.push({
          data: {
            changeId,
            kind: rng.pick(["compact", "clear"] as const),
            outcome: rng.pick(["completed", "failed"] as const),
          },
          scope: rng.bool(0.5) ? { turnId: pickTurn() } : undefined,
          type: "context.settled",
        } as TranscriptSessionEvent);
      }
    }
  }
  return events;
}

interface ParsedNdjsonStream {
  readonly visibleSeqs: readonly number[];
  readonly nextCursor: number;
  readonly positionCursors: readonly number[];
  readonly ended: boolean;
}

function parseNdjsonWithCursor(text: string, startIndex: number): ParsedNdjsonStream {
  let cursor = startIndex;
  const visibleSeqs: number[] = [];
  const positionCursors: number[] = [];
  let ended = false;
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const rec = JSON.parse(trimmed) as Record<string, unknown>;
    if (rec.$eve === "heartbeat") continue;
    if (rec.$eve === "position") {
      const next = rec.next as number;
      positionCursors.push(next);
      cursor = next;
      continue;
    }
    if (rec.$eve === "stream.ended" || rec.$eve === "stream.lease-ended") {
      ended = true;
      continue;
    }
    const facts = rec.facts as readonly { readonly data?: { readonly seq?: number } }[] | undefined;
    const lineSeq = facts?.[0]?.data?.seq;
    if (typeof lineSeq === "number") visibleSeqs.push(lineSeq);
    cursor += 1;
  }
  return { ended, nextCursor: cursor, positionCursors, visibleSeqs };
}

const DEFAULT_SEEDS = 60;
const SEEDS = Number(process.env.DST_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = 20_262_100;
const BATCH_SIZE = 100;
const seedBatches: readonly { readonly label: string; readonly indices: readonly number[] }[] =
  Array.from({ length: Math.ceil(SEEDS / BATCH_SIZE) }, (_, b) => {
    const start = b * BATCH_SIZE;
    const end = Math.min(SEEDS, start + BATCH_SIZE);
    return {
      indices: Array.from({ length: end - start }, (_, i) => start + i),
      label: `${start}..${end - 1}`,
    };
  });

describe("transcript-blocks chunk-hydration equivalence & fetch-handler SSE resume-cursor property fuzzers", () => {
  it.each(seedBatches)(
    "satisfies exact reduce(full) === reduce(hydrate(serialize(reduce(prefix))), suffix) across every split index k ($label)",
    ({ indices }) => {
      for (const s of indices) {
        const seed = BASE_SEED + s;
        const rng = mulberry32(seed);
        const events = generateTranscriptStream(rng);
        const full = reduceTranscriptBlockEvents(events, createTranscriptBlockState());

        for (let k = 0; k <= events.length; k += 1) {
          const prefix = reduceTranscriptBlockEvents(
            events.slice(0, k),
            createTranscriptBlockState(),
          );
          const hydrated = JSON.parse(JSON.stringify(prefix)) as TranscriptBlockState;
          const resumed = reduceTranscriptBlockEvents(events.slice(k), hydrated);
          try {
            expect(resumed).toEqual(full);
          } catch (error) {
            throw new Error(
              `Chunk-hydration divergence at seed=${seed}, split k=${k}/${events.length}: ${
                error instanceof Error ? error.message : String(error)
              }\nprefix=${JSON.stringify(events.slice(0, k))}\nsuffix=${JSON.stringify(events.slice(k))}`,
            );
          }
        }
      }
    },
  );

  it(`preserves monotonic resume cursors with zero dropped/duplicated visible lines across trailing filtered child events for ${Math.min(SEEDS, 100)} seeded streams`, async () => {
    const runs = Math.min(SEEDS, 100);
    for (let s = 0; s < runs; s += 1) {
      const seed = BASE_SEED + 50_000 + s;
      const rng = mulberry32(seed);
      const kv = createMemoryStorage();
      const rootSessionId = `root-${seed}`;
      const childSessionId = `${rootSessionId}::sub::child-${seed}`;
      const totalLines = rng.int(1, 14);
      const keepMask: boolean[] = Array.from({ length: totalLines }, () => rng.bool(0.5));
      if (s % 3 === 0 && totalLines >= 2) {
        keepMask[totalLines - 1] = false;
        if (totalLines >= 3) keepMask[totalLines - 2] = false;
      }

      const lineStore = createStoredLineStore(kv);
      const encoder = new TextEncoder();
      for (let seq = 0; seq < totalLines; seq += 1) {
        const line: StoredLine = {
          at: new Date(1_700_000_000_000 + seq * 1_000).toISOString(),
          facts: [
            {
              data: { keep: keepMask[seq], seq },
              type: "data.appended",
            },
          ],
        };
        await lineStore.append(childSessionId, encoder.encode(`${JSON.stringify(line)}\n`));
      }

      const runtime = createAgent(
        {
          instructions: "Echo.",
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        },
        { storage: createStorageStrategy("memory", () => kv) },
      );

      const handle = createFetchHandler(runtime, {
        public: true,
        transformChildEvent: (event) => {
          const facts = (
            event as { readonly facts?: readonly { readonly data?: { readonly keep?: boolean } }[] }
          ).facts;
          return facts?.[0]?.data?.keep === true ? event : null;
        },
      });

      const expectedVisible = (fromSeq: number): number[] =>
        keepMask.flatMap((keep, seq) => (keep && seq >= fromSeq ? [seq] : []));

      const testOffsets = [
        0,
        rng.int(0, totalLines),
        totalLines,
        -rng.int(1, Math.min(totalLines + 2, 6)),
      ];

      for (const offset of testOffsets) {
        const includeTail = rng.bool(0.5);
        const query = new URLSearchParams({
          follow: "false",
          ...(includeTail && { includeTailIndex: "1" }),
          startIndex: String(offset),
        });
        const resp = await handle(
          new Request(
            `https://eve.local/eve/v1/session/${encodeURIComponent(childSessionId)}/stream?${query}`,
          ),
        );
        expect(resp.status).toBe(200);
        const effectiveStart = offset < 0 ? Math.max(0, totalLines + offset) : offset;
        const bodyText = await resp.text();
        const parsed = parseNdjsonWithCursor(bodyText, effectiveStart);

        expect(parsed.ended).toBe(true);
        expect(parsed.visibleSeqs).toEqual(expectedVisible(effectiveStart));

        for (let i = 1; i < parsed.positionCursors.length; i += 1) {
          expect(parsed.positionCursors[i]!).toBeGreaterThan(parsed.positionCursors[i - 1]!);
        }

        const expectedFinalCursor = Math.max(effectiveStart, totalLines);
        expect(parsed.nextCursor).toBe(expectedFinalCursor);

        const resumedResp = await handle(
          new Request(
            `https://eve.local/eve/v1/session/${encodeURIComponent(childSessionId)}/stream?follow=false&startIndex=${parsed.nextCursor}`,
          ),
        );
        expect(resumedResp.status).toBe(200);
        const resumedParsed = parseNdjsonWithCursor(await resumedResp.text(), parsed.nextCursor);
        expect(resumedParsed.visibleSeqs).toEqual([]);
        expect(resumedParsed.nextCursor).toBe(parsed.nextCursor);
      }
    }
  });

  it("does not skip unemitted bufferedTail lines when the lease expires mid-tail", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const kv = createMemoryStorage();
      const lineStore = createStoredLineStore(kv);
      const childSessionId = "root-midtail::sub::child-midtail";
      const encoder = new TextEncoder();
      const totalLines = 6;
      for (let seq = 0; seq < totalLines; seq += 1) {
        const line: StoredLine = {
          at: new Date(1_700_000_000_000 + seq * 1_000).toISOString(),
          facts: [{ data: { keep: seq !== 5, seq }, type: "data.appended" }],
        };
        await lineStore.append(childSessionId, encoder.encode(`${JSON.stringify(line)}\n`));
      }

      const runtime = createAgent(
        {
          instructions: "Echo.",
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        },
        { storage: createStorageStrategy("memory", () => kv) },
      );

      const handle = createFetchHandler(runtime, {
        public: true,
        transformChildEvent: (event) => {
          const facts = (
            event as { readonly facts?: readonly { readonly data?: { readonly keep?: boolean } }[] }
          ).facts;
          return facts?.[0]?.data?.keep === true ? event : null;
        },
      });

      const resp = await handle(
        new Request(
          `https://eve.local/eve/v1/session/${encodeURIComponent(childSessionId)}/stream?follow=true&includeTailIndex=1&startIndex=0`,
        ),
      );
      expect(resp.status).toBe(200);
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let firstLegText = "";

      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      firstLegText += decoder.decode(firstChunk.value, { stream: true });

      const secondChunk = await reader.read();
      expect(secondChunk.done).toBe(false);
      firstLegText += decoder.decode(secondChunk.value, { stream: true });

      await vi.advanceTimersByTimeAsync(SESSION_STREAM_LEASE_MS + 100);

      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        firstLegText += decoder.decode(chunk.value, { stream: true });
      }
      firstLegText += decoder.decode();

      const firstLeg = parseNdjsonWithCursor(firstLegText, 0);
      expect(firstLeg.ended).toBe(true);
      expect(firstLeg.visibleSeqs.length).toBeLessThan(totalLines - 1);
      expect(firstLeg.nextCursor).toBeLessThan(totalLines);

      const secondResp = await handle(
        new Request(
          `https://eve.local/eve/v1/session/${encodeURIComponent(childSessionId)}/stream?follow=false&startIndex=${firstLeg.nextCursor}`,
        ),
      );
      expect(secondResp.status).toBe(200);
      const secondLeg = parseNdjsonWithCursor(await secondResp.text(), firstLeg.nextCursor);
      expect(secondLeg.ended).toBe(true);
      expect([...firstLeg.visibleSeqs, ...secondLeg.visibleSeqs]).toEqual([0, 1, 2, 3, 4]);
      expect(secondLeg.nextCursor).toBe(totalLines);
    } finally {
      vi.useRealTimers();
    }
  });
});
