import { describe, expect, it } from "vitest";

import { applyRecordDelta, diffRecord } from "./record-delta.js";

const json = (value: unknown) => JSON.stringify(value);
const ids = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `d_${from + i}`);

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomValue(rand: () => number, depth: number): unknown {
  const roll = rand();
  if (depth > 3 || roll < 0.3) {
    return [null, true, false, 0, 1.5, "", "x", "__proto__", `s${Math.floor(rand() * 5)}`][
      Math.floor(rand() * 9)
    ];
  }
  if (roll < 0.6) {
    return Array.from({ length: Math.floor(rand() * 5) }, () => randomValue(rand, depth + 1));
  }
  const keys = ["a", "b", "1", "0", "__proto__", "constructor", "z"];
  return Object.fromEntries(
    keys.filter(() => rand() < 0.5).map((key) => [key, randomValue(rand, depth + 1)]),
  );
}

function mutate(rand: () => number, value: unknown, depth = 0): unknown {
  if (rand() < 0.25 || depth > 3) return randomValue(rand, depth);
  if (Array.isArray(value)) {
    const out = value.map((item) => (rand() < 0.3 ? mutate(rand, item, depth + 1) : item));
    if (rand() < 0.4) out.splice(0, Math.floor(rand() * 3));
    if (rand() < 0.4) out.push(randomValue(rand, depth + 1));
    return out;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(() => rand() > 0.15);
    const mutated = entries.map(([key, item]) =>
      rand() < 0.4 ? [key, mutate(rand, item, depth + 1)] : [key, item],
    );
    if (rand() < 0.3) mutated.push([`k${Math.floor(rand() * 4)}`, randomValue(rand, depth + 1)]);
    if (rand() < 0.1) mutated.reverse();
    return Object.fromEntries(mutated);
  }
  return randomValue(rand, depth);
}

describe("record deltas", () => {
  it.each([
    {
      after: { deliveredIds: ids(1, 257), fence: 2 },
      before: { deliveredIds: ids(0, 256), fence: 2 },
      name: "a sliding id window",
      wire: '{"deliveredIds":[2,1,255,"d_256"]}',
    },
    {
      after: { pendingInputs: [{ m: "b" }], tail: ["u1", "a1", "u2"] },
      before: { pendingInputs: [{ m: "a" }, { m: "b" }], tail: ["u1", "a1"] },
      name: "a queue shift and a history append",
      wire: '{"pendingInputs":[2,1,1],"tail":[2,0,2,"u2"]}',
    },
    {
      after: {
        state: { view: { calls: { c1: { status: "settled" }, c2: { status: "running" } } } },
      },
      before: { ownerId: "o", state: { view: { calls: { c1: { status: "running" } } } } },
      name: "a nested change, an addition, and a removal",
      wire: '{"ownerId":[1],"state":{"view":{"calls":{"c1":{"status":[0,"settled"]},"c2":[0,{"status":"running"}]}}}}',
    },
    {
      after: { nested: { b: 1, a: 1 } },
      before: { nested: { a: 1, b: 1 } },
      name: "a nested key reorder",
      wire: '{"nested":[0,{"b":1,"a":1}]}',
    },
  ])("encodes $name compactly and reproduces it exactly", ({ after, before, wire }) => {
    const delta = diffRecord(before, after);
    expect(json(delta)).toBe(wire);
    expect(json(applyRecordDelta(before, JSON.parse(json(delta))))).toBe(json(after));
  });

  it("round-trips random documents byte-identically through the wire form", () => {
    const rand = mulberry32(7);
    for (let round = 0; round < 3000; round += 1) {
      const before = { root: randomValue(rand, 0), keep: randomValue(rand, 1) };
      const after = { ...before, root: mutate(rand, before.root) };
      const wire = JSON.parse(json(diffRecord(before, after)));
      const rebuilt = applyRecordDelta(JSON.parse(json(before)), wire);
      expect(json(rebuilt)).toBe(json(after));
      expect(Object.getPrototypeOf(rebuilt)).toBe(Object.prototype);
    }
  });

  it("treats undefined fields as absent and rejects patches that do not fit their base", () => {
    expect(diffRecord({ a: 1, b: undefined }, { a: 1, c: undefined })).toEqual({});
    expect(() => applyRecordDelta({ list: [1] }, { list: [2, 0, 2] })).toThrow(/does not fit/);
    expect(() => applyRecordDelta({ value: 1 }, { value: { inner: [0, 1] } })).toThrow(
      /non-object/,
    );
  });
});
