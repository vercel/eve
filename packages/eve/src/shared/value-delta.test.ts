import { describe, expect, it } from "vitest";

import { isDeeplyFrozen, snapshotValue } from "#shared/value-delta.js";

describe("value snapshots", () => {
  it("detects a mutable node deep inside frozen state, also after a cached check", () => {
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
  });

  it("copies dictionaries in snapshots and preserves their null prototype", () => {
    const table: Record<string, string> = Object.create(null);
    table["__proto__"] = "Alice's row";
    const snapshot = snapshotValue(table);
    table.bob = "Bob's row";

    expect(Object.keys(snapshot)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(snapshot)).toBeNull();
    expect(snapshot["__proto__"]).toBe("Alice's row");
  });
});
