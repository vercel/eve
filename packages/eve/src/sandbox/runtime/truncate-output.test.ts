import { describe, expect, it } from "vitest";

import {
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  capLineLength,
  truncateHead,
  truncateTail,
  truncateUtf8Bytes,
} from "#sandbox/runtime/truncate-output.js";

describe("truncateTail", () => {
  it("returns small text unchanged", () => {
    const result = truncateTail("line 1\nline 2\nline 3");
    expect(result.truncated).toBe(false);
    expect(result.output).toBe("line 1\nline 2\nline 3");
    expect(result.totalLines).toBe(3);
    expect(result.outputLines).toBe(3);
  });

  it("keeps the last lines when truncating by line count", () => {
    const lines = Array.from({ length: MAX_OUTPUT_LINES + 500 }, (_, i) => `line ${i + 1}`);
    const result = truncateTail(lines.join("\n"));
    expect(result.truncated).toBe(true);
    expect(result.outputLines).toBe(MAX_OUTPUT_LINES);
    expect(result.output).toContain(`line ${MAX_OUTPUT_LINES + 500}`);
    expect(result.output).not.toContain("line 1\n");
  });

  it("keeps the last lines when truncating by bytes", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i}: ${"x".repeat(490)}`);
    const result = truncateTail(lines.join("\n"));
    expect(result.truncated).toBe(true);
    expect(result.output).toContain("199:");
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it("caps individual lines at the max line length", () => {
    const longLine = "x".repeat(MAX_LINE_LENGTH + 500);
    const result = truncateTail(`short\n${longLine}`);
    expect(result.truncated).toBe(false);
    const lines = result.output.split("\n");
    expect(lines[1]?.length).toBeLessThanOrEqual(MAX_LINE_LENGTH + 20);
    expect(lines[1]).toContain("[truncated]");
  });

  it("keeps all MAX_OUTPUT_LINES when the input ends with a trailing newline", () => {
    const text =
      Array.from({ length: MAX_OUTPUT_LINES }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const result = truncateTail(text);
    expect(result.truncated).toBe(false);
    expect(result.totalLines).toBe(MAX_OUTPUT_LINES);
    expect(result.outputLines).toBe(MAX_OUTPUT_LINES);
    expect(result.output.startsWith("line 1\n")).toBe(true);
    expect(result.output.endsWith(`line ${MAX_OUTPUT_LINES}\n`)).toBe(true);
  });

  it("returns empty text unchanged", () => {
    const result = truncateTail("");
    expect(result.truncated).toBe(false);
    expect(result.output).toBe("");
    expect(result.totalLines).toBe(0);
  });
});

describe("truncateHead", () => {
  it("returns small text unchanged", () => {
    const result = truncateHead("line 1\nline 2\nline 3");
    expect(result.truncated).toBe(false);
    expect(result.output).toBe("line 1\nline 2\nline 3");
    expect(result.totalLines).toBe(3);
    expect(result.outputLines).toBe(3);
  });

  it("keeps the first lines when truncating by line count", () => {
    const lines = Array.from({ length: MAX_OUTPUT_LINES + 500 }, (_, i) => `line ${i + 1}`);
    const result = truncateHead(lines.join("\n"));
    expect(result.truncated).toBe(true);
    expect(result.outputLines).toBe(MAX_OUTPUT_LINES);
    expect(result.output).toContain("line 1\n");
    expect(result.output).not.toContain(`line ${MAX_OUTPUT_LINES + 500}`);
  });

  it("keeps the first lines when truncating by bytes", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i}: ${"x".repeat(490)}`);
    const result = truncateHead(lines.join("\n"));
    expect(result.truncated).toBe(true);
    expect(result.output).toContain("0:");
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it("caps individual lines at the max line length", () => {
    const longLine = "x".repeat(MAX_LINE_LENGTH + 500);
    const result = truncateHead(`${longLine}\nshort`);
    expect(result.truncated).toBe(false);
    const lines = result.output.split("\n");
    expect(lines[0]?.length).toBeLessThanOrEqual(MAX_LINE_LENGTH + 20);
    expect(lines[0]).toContain("[truncated]");
  });
});

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("capLineLength", () => {
  it("does not split a surrogate pair at the cap", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(LONE_SURROGATE.test(capped)).toBe(false);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
  });

  it("keeps a surrogate pair that ends exactly at the cap", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });

  it("keeps truncateHead and truncateTail output well-formed for astral lines", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀${"y".repeat(10)}`;
    expect(LONE_SURROGATE.test(truncateHead(line).output)).toBe(false);
    expect(LONE_SURROGATE.test(truncateTail(line).output)).toBe(false);
  });
});

describe("truncateUtf8Bytes", () => {
  it("reports metadata for text within the default budget", () => {
    expect(truncateUtf8Bytes("héllo")).toEqual({
      output: "héllo",
      truncated: false,
      originalBytes: 6,
      keptBytes: 6,
    });
  });

  it("defaults to MAX_OUTPUT_BYTES", () => {
    const fits = truncateUtf8Bytes("a".repeat(MAX_OUTPUT_BYTES));
    expect(fits.truncated).toBe(false);
    const over = truncateUtf8Bytes("a".repeat(MAX_OUTPUT_BYTES + 1));
    expect(over.truncated).toBe(true);
    expect(over.keptBytes).toBe(MAX_OUTPUT_BYTES);
    expect(over.originalBytes).toBe(MAX_OUTPUT_BYTES + 1);
  });

  it("keeps the last MAX_OUTPUT_BYTES by default when truncating the tail", () => {
    const result = truncateUtf8Bytes(`head${"a".repeat(MAX_OUTPUT_BYTES)}`, { direction: "tail" });
    expect(result).toEqual({
      output: "a".repeat(MAX_OUTPUT_BYTES),
      truncated: true,
      originalBytes: MAX_OUTPUT_BYTES + 4,
      keptBytes: MAX_OUTPUT_BYTES,
    });
  });

  it("handles empty input with any budget", () => {
    for (const maxBytes of [0, 1, MAX_OUTPUT_BYTES]) {
      expect(truncateUtf8Bytes("", { maxBytes })).toEqual({
        output: "",
        truncated: false,
        originalBytes: 0,
        keptBytes: 0,
      });
    }
  });

  it("keeps nothing with a zero budget in both directions", () => {
    for (const direction of ["head", "tail"] as const) {
      expect(truncateUtf8Bytes("abc", { maxBytes: 0, direction })).toEqual({
        output: "",
        truncated: true,
        originalBytes: 3,
        keptBytes: 0,
      });
    }
  });

  it("does not truncate when the text exactly fills the budget", () => {
    const result = truncateUtf8Bytes("a€", { maxBytes: 4 });
    expect(result).toEqual({ output: "a€", truncated: false, originalBytes: 4, keptBytes: 4 });
  });

  it("backs off to a code point boundary when truncating the head", () => {
    expect(truncateUtf8Bytes("a€b", { maxBytes: 2 })).toMatchObject({
      output: "a",
      keptBytes: 1,
      truncated: true,
    });
    expect(truncateUtf8Bytes("a€b", { maxBytes: 3 }).output).toBe("a");
    expect(truncateUtf8Bytes("a€b", { maxBytes: 4 }).output).toBe("a€");
  });

  it("advances to a code point boundary when truncating the tail", () => {
    expect(truncateUtf8Bytes("a€b", { maxBytes: 2, direction: "tail" })).toMatchObject({
      output: "b",
      keptBytes: 1,
      truncated: true,
    });
    expect(truncateUtf8Bytes("a€b", { maxBytes: 3, direction: "tail" }).output).toBe("b");
    expect(truncateUtf8Bytes("a€b", { maxBytes: 4, direction: "tail" }).output).toBe("€b");
  });

  it("drops a four-byte code point that does not fit", () => {
    for (const direction of ["head", "tail"] as const) {
      for (const maxBytes of [1, 2, 3]) {
        expect(truncateUtf8Bytes("😀", { maxBytes, direction })).toEqual({
          output: "",
          truncated: true,
          originalBytes: 4,
          keptBytes: 0,
        });
      }
    }
  });

  it("never emits replacement characters or exceeds the budget at any boundary", () => {
    const text = "aé€😀b\n日本語🇺🇸z";
    const originalBytes = Buffer.byteLength(text, "utf8");
    for (const direction of ["head", "tail"] as const) {
      for (let maxBytes = 0; maxBytes <= originalBytes + 1; maxBytes++) {
        const result = truncateUtf8Bytes(text, { maxBytes, direction });
        expect(result.output).not.toContain("\uFFFD");
        expect(LONE_SURROGATE.test(result.output)).toBe(false);
        expect(result.originalBytes).toBe(originalBytes);
        expect(result.keptBytes).toBe(Buffer.byteLength(result.output, "utf8"));
        expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.keptBytes).toBeGreaterThan(maxBytes - 4);
        expect(result.truncated).toBe(maxBytes < originalBytes);
        if (direction === "head") {
          expect(text.startsWith(result.output)).toBe(true);
        } else {
          expect(text.endsWith(result.output)).toBe(true);
        }
      }
    }
  });

  it("may split combining sequences on a code point boundary", () => {
    const result = truncateUtf8Bytes("e\u0301", { maxBytes: 2 });
    expect(result).toMatchObject({ output: "e", keptBytes: 1, truncated: true });
  });

  it("counts lone surrogates as their replacement character encoding", () => {
    expect(truncateUtf8Bytes("\ud800")).toEqual({
      output: "\uFFFD",
      truncated: false,
      originalBytes: 3,
      keptBytes: 3,
    });
  });

  it("rejects budgets that are not non-negative integers", () => {
    for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => truncateUtf8Bytes("abc", { maxBytes })).toThrow(RangeError);
    }
  });
});
