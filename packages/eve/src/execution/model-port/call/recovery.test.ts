import { describe, expect, it } from "vitest";

import { resolveMaxOutputTokens } from "#execution/model-port/call/recovery.js";

describe("resolveMaxOutputTokens", () => {
  it("clamps output tokens to available context window headroom and lower default targets", () => {
    expect(resolveMaxOutputTokens(200_000, 10_000, undefined)).toBe(32_768);
    expect(resolveMaxOutputTokens(200_000, 197_000, undefined)).toBe(3_000);
    expect(resolveMaxOutputTokens(8_192, 6_000, undefined, 8_192)).toBe(2_192);
    expect(resolveMaxOutputTokens(128_000, 10_000, 16_384, 8_192)).toBe(8_192);
    expect(resolveMaxOutputTokens(128_000, 10_000, 4_096, 8_192)).toBe(4_096);
    expect(resolveMaxOutputTokens(128_000, 10_000, null)).toBeUndefined();
  });
});
