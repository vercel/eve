import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";

import { deepEqual } from "#shared/deep-equal.js";

const message = (text: string) => ({
  content: [
    { text, type: "text" },
    { data: new Uint8Array([1, 2]), mediaType: "image/png", type: "file" },
  ],
  role: "user",
});

describe("deepEqual", () => {
  it.each<[string, unknown, unknown]>([
    ["equal primitives", 1, 1],
    ["NaN", Number.NaN, Number.NaN],
    ["signed zeros", 0, -0],
    ["null and undefined", null, undefined],
    ["number and string", 1, "1"],
    ["equal messages", [message("hi")], [message("hi")]],
    ["different message text", [message("hi")], [message("bye")]],
    ["different bytes", new Uint8Array([1, 2]), new Uint8Array([1, 3])],
    [
      "equal byte views at different offsets",
      new Uint8Array([9, 1, 2]).subarray(1),
      new Uint8Array([1, 2]),
    ],
    ["equal ArrayBuffers", new Uint8Array([1]).buffer, new Uint8Array([1]).buffer],
    ["undefined-valued key and missing key", { a: undefined }, {}],
    ["arrays of different length", [1, 2], [1, 2, 3]],
    ["array and array-like object", [1], { 0: 1 }],
    ["null prototype and plain object", Object.assign(Object.create(null), { a: 1 }), { a: 1 }],
    ["equal URLs", new URL("https://a.test/x"), new URL("https://a.test/x")],
    ["different URLs", new URL("https://a.test/x"), new URL("https://a.test/y")],
    ["different Dates", new Date(1), new Date(2)],
    ["equal Maps", new Map([["a", { b: 1 }]]), new Map([["a", { b: 1 }]])],
    ["different Maps", new Map([["a", 1]]), new Map([["a", 2]])],
    ["different Sets", new Set([1]), new Set([2])],
  ])("agrees with node:util for %s", (_name, a, b) => {
    expect(deepEqual(a, b)).toBe(isDeepStrictEqual(a, b));
  });
});
