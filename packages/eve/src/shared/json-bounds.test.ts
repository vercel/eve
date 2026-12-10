import { describe, expect, it } from "vitest";

import { checkJsonBounds } from "#shared/json-bounds.js";

describe("checkJsonBounds", () => {
  it("rejects own __proto__ keys to block prototype pollution", () => {
    const poisoned = JSON.parse('{"ok":1,"nested":{"__proto__":{"polluted":true}}}') as unknown;
    expect(checkJsonBounds(poisoned)).toBe("prototype");
  });

  it("rejects payloads exceeding maxDepth, maxNodes, or maxBytes", () => {
    expect(checkJsonBounds({ a: { b: { c: 1 } } }, { maxDepth: 2 })).toBe("complexity");
    expect(checkJsonBounds([1, 2, 3, 4], { maxNodes: 3 })).toBe("complexity");
    expect(checkJsonBounds({ key: "abcdef" }, { maxBytes: 5 })).toBe("size");
    expect(checkJsonBounds({ key: "ok" }, { maxBytes: 20, maxDepth: 4, maxNodes: 10 })).toBe(
      undefined,
    );
  });
});
