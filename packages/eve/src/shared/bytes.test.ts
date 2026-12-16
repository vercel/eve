import { describe, expect, it } from "vitest";

import { base64ToBytes, bytesToBase64, utf8ByteLength } from "#shared/bytes.js";

describe("bytes", () => {
  it.each(["", "ascii", "héllo 😀", "\ud800 lone surrogate"])(
    "counts UTF-8 bytes of %j like Buffer",
    (value) => {
      expect(utf8ByteLength(value)).toBe(Buffer.byteLength(value, "utf8"));
    },
  );

  it("encodes bytes as base64 like Buffer, including large payloads", () => {
    const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });

  it.each([
    "aGVsbG8=",
    "aGVsbG8",
    "aGVsbA",
    "aGVsbG8gd29ybGQ",
    "-_-_",
    "aGVs\nbG8=",
    "aGVsbG8=d29y",
    "aGVsb",
  ])("decodes %j leniently like Buffer", (base64) => {
    expect(base64ToBytes(base64)).toEqual(new Uint8Array(Buffer.from(base64, "base64")));
  });
});
