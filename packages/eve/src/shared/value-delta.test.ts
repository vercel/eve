import { describe, expect, it } from "vitest";

import { copyView, emptySessionView } from "#protocol/session-projection/fold.js";
import type { CallRow, SessionView } from "#protocol/session-projection/tables.js";
import {
  applyValueDelta,
  diffValue,
  snapshotMutableParts,
} from "#execution/session/value-delta.js";
import { isDeeplyFrozen, snapshotValue } from "#shared/value-delta.js";

describe("value deltas", () => {
  it("share deeply frozen parts of a snapshot and copy the parts that can change", () => {
    const message = Object.freeze({ role: "user", content: Object.freeze(["Alice's note"]) });
    const thawed = { role: "assistant", content: ["Bob's reply"] };
    const shallow = Object.freeze({ role: "tool", output: { rows: [1] } });
    const history = [message, thawed, shallow];

    const snapshot = snapshotMutableParts(history);
    thawed.content.push("edited");
    shallow.output.rows.push(2);

    expect(snapshot).not.toBe(history);
    expect(snapshot[0]).toBe(message);
    expect(snapshot[1]).toStrictEqual({ role: "assistant", content: ["Bob's reply"] });
    expect(snapshot[2]).toStrictEqual({ role: "tool", output: { rows: [1] } });
    expect(snapshotMutableParts(Object.freeze([message]))).toStrictEqual([message]);
    expect(diffValue(snapshotMutableParts(history), history)).toStrictEqual(
      diffValue(snapshotValue(history), history),
    );
  });

  it("detect a mutable node deep inside frozen state, also after a cached check", () => {
    const leaf = { notes: ["Alice's draft"] };
    const frozenTree = (depth: number): unknown =>
      Object.freeze(
        depth === 0
          ? Object.freeze(Array.from({ length: 40 }, (_, index) => Object.freeze({ index })))
          : Object.freeze({ child: frozenTree(depth - 1), sibling: Object.freeze([depth]) }),
      );
    const state = Object.freeze({ deep: frozenTree(6), open: leaf });
    expect(isDeeplyFrozen(state)).toBe(false);
    expect(isDeeplyFrozen(state.deep)).toBe(true);
    expect(isDeeplyFrozen(state.deep)).toBe(true);
    expect(isDeeplyFrozen(Object.freeze({ deep: state.deep, open: Object.freeze(leaf) }))).toBe(
      false,
    );
    expect(snapshotMutableParts(state).deep).toBe(state.deep);
    expect(snapshotMutableParts(state).open).not.toBe(leaf);
  });

  it("rebuild the next value exactly after crossing a serialization boundary", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const random = seededRandom(seed);
      const base = randomValue(random, 4);
      const next = edit(base, random, 4);

      const rebuilt = applyValueDelta(
        structuredClone(base),
        structuredClone(diffValue(base, next)),
      );

      expect(rebuilt, `seed ${seed}`).toStrictEqual(next);
      expect(layout(rebuilt), `seed ${seed}`).toBe(layout(next));
    }
  });

  it("carry only what changed and share every unchanged entry with the base", () => {
    const history = Array.from({ length: 50 }, (_, index) => ({
      content: `Alice's message ${index}`,
      role: "user",
    }));
    const base = {
      sequence: 4,
      session: { history, system: "You help Alice and Bob plan their projects." },
    };
    const next = {
      ...base,
      sequence: 5,
      session: {
        ...base.session,
        history: [...history, { content: "Bob's reply", role: "assistant" }],
      },
    };

    const delta = diffValue(base, next);
    const rebuilt = applyValueDelta(base, delta);

    expect(JSON.stringify(delta)).toContain("Bob's reply");
    expect(JSON.stringify(delta)).not.toMatch(/Alice's message|You help Alice/);
    expect(rebuilt).toStrictEqual(next);
    expect(rebuilt.session.history[0]).toBe(history[0]);
    expect(diffValue(base, snapshotValue(base))).toBeUndefined();
  });

  it("carry one added row of a session projection table, not the whole table", () => {
    const base = emptySessionView();
    for (let index = 0; index < 100; index++) {
      settleCall(base, `call_${index}`, `Alice's report ${index}`);
    }
    const next = copyView(base);
    settleCall(next, "call_100", "Bob's reply");

    const delta = diffValue(snapshotValue(base), next);

    expect(JSON.stringify(delta)).toContain("Bob's reply");
    expect(JSON.stringify(delta)).not.toContain("Alice's report");
    expect(applyValueDelta(base, delta)).toStrictEqual(next);
  });

  it("copy dictionaries in snapshots and rebuild them as dictionaries", () => {
    const table: Record<string, string> = Object.create(null);
    table["__proto__"] = "Alice's row";
    const snapshot = snapshotValue(table);
    table.bob = "Bob's row";

    const rebuilt = applyValueDelta(snapshot, diffValue(snapshot, table));

    expect(Object.keys(snapshot)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(rebuilt)).toBeNull();
    expect(rebuilt).toStrictEqual(table);
    expect(applyValueDelta({ ...table }, diffValue({ ...table }, table))).toStrictEqual(table);
  });
});

function settleCall(view: SessionView, callId: string, output: string): void {
  (view.calls as Record<string, CallRow>)[callId] = {
    callId,
    capability: { kind: "tool", name: "search_notes" },
    introducedAt: 1,
    output,
    owner: { runId: "run_1" },
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "settled",
  };
}

type Random = () => number;

const KEYS = ["alice", "bob", "status", "history", "turnId", "1", "10"];

function seededRandom(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: Random, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!;
}

function randomValue(random: Random, depth: number): unknown {
  const kind = depth === 0 ? pick(random, LEAVES) : pick(random, [...LEAVES, "array", "object"]);
  switch (kind) {
    case "array":
      return Array.from({ length: Math.floor(random() * 4) }, () => randomValue(random, depth - 1));
    case "object":
      return Object.fromEntries(
        KEYS.filter(() => random() < 0.4).map((key) => [key, randomValue(random, depth - 1)]),
      );
    case "string":
      return pick(random, ["", "draft", "ready for Bob"]);
    case "number":
      return pick(random, [0, -0, 1, 2.5, Number.NaN]);
    case "date":
      return new Date(Math.floor(random() * 4) * 86_400_000);
    case "bytes":
      return new Uint8Array([Math.floor(random() * 3)]);
    default:
      return pick(random, [true, false, null, undefined]);
  }
}

const LEAVES = ["string", "number", "date", "bytes", "literal"] as const;

function edit(value: unknown, random: Random, depth: number): unknown {
  if (random() < 0.3) return value;
  if (Array.isArray(value)) {
    const next = value.map((entry) => edit(entry, random, depth - 1));
    if (random() < 0.3) next.push(randomValue(random, depth - 1));
    if (random() < 0.2) next.pop();
    if (random() < 0.2) next.unshift(randomValue(random, depth - 1));
    return next;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    !(value instanceof Date) &&
    !ArrayBuffer.isView(value)
  ) {
    const entries = Object.entries(value).flatMap(([key, entry]): [string, unknown][] =>
      random() < 0.15 ? [] : [[key, edit(entry, random, depth - 1)]],
    );
    if (random() < 0.3) entries.push([pick(random, KEYS), randomValue(random, depth - 1)]);
    if (random() < 0.2) entries.reverse();
    return Object.fromEntries(entries);
  }
  return random() < 0.5 ? randomValue(random, depth) : value;
}

function layout(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry === undefined ? "<undefined>" : entry,
  );
}
