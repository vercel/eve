import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sha256Base64Url, sha256Hex, sha256HexAsync } from "#shared/sha256.js";

describe("sha256", () => {
  it.each([
    "",
    "abc",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "héllo 😀 \ud800 lone surrogate",
    "x".repeat(100_000),
  ])("matches node:crypto for a %#-th input", async (input) => {
    const hash = createHash("sha256").update(input);
    const node = hash.copy();
    const expectedHex = hash.digest("hex");
    expect(sha256Hex(input)).toBe(expectedHex);
    expect(await sha256HexAsync(input)).toBe(expectedHex);
    expect(sha256Base64Url(input)).toBe(node.digest("base64url"));
  });
});
