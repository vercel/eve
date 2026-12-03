import { describe, expect, it } from "vitest";

import { decodeWireBytes, encodeWireBytes } from "#execution/session/wire-codec.js";

describe("wire-codec (devalue)", () => {
  it("preserves URL, Uint8Array, Date, Map, Set, and undefined across round-trips", () => {
    const input = {
      url: new URL("https://example.com/files/a.png?token=1"),
      bytes: new Uint8Array([1, 2, 3, 255]),
      date: new Date("2026-12-02T00:00:00.000Z"),
      map: new Map([["k", 42]]),
      set: new Set(["a", "b"]),
      missing: undefined,
    };

    const bytes = encodeWireBytes(input);
    const roundTripped = decodeWireBytes<typeof input>(bytes);

    expect(roundTripped.url).toBeInstanceOf(URL);
    expect(roundTripped.url.href).toBe("https://example.com/files/a.png?token=1");
    expect(roundTripped.bytes).toBeInstanceOf(Uint8Array);
    expect([...roundTripped.bytes]).toEqual([1, 2, 3, 255]);
    expect(roundTripped.date).toBeInstanceOf(Date);
    expect(roundTripped.date.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    expect(roundTripped.map).toBeInstanceOf(Map);
    expect(roundTripped.map.get("k")).toBe(42);
    expect(roundTripped.set).toBeInstanceOf(Set);
    expect([...roundTripped.set]).toEqual(["a", "b"]);
    expect(Object.hasOwn(roundTripped, "missing")).toBe(true);
    expect(roundTripped.missing).toBeUndefined();
  });
});
