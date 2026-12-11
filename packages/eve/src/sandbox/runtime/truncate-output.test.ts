import { describe, expect, it } from "vitest";

import {
  capLineLength,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateTail,
  truncateWithMetadata,
} from "#sandbox/runtime/truncate-output.js";

function isWellFormedUtf16(text: string): boolean {
  return Buffer.from(text, "utf8").toString("utf8") === text;
}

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

  it("returns text that exactly fills the byte budget unchanged", () => {
    const text = `${"x".repeat(1000)}\n`.repeat(51) + "y".repeat(149);
    expect(Buffer.byteLength(text, "utf8")).toBe(MAX_OUTPUT_BYTES);
    const result = truncateTail(text);
    expect(result.truncated).toBe(false);
    expect(result.output).toBe(text);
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

describe("capLineLength", () => {
  it("never splits a surrogate pair at the cut point", () => {
    const line = `${"a".repeat(MAX_LINE_LENGTH - 1)}\u{1F600}b`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"a".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(isWellFormedUtf16(capped)).toBe(true);
  });

  it("keeps whole astral characters when the cut lands between pairs", () => {
    const capped = capLineLength("\u{1F600}".repeat(MAX_LINE_LENGTH));
    expect(capped).toBe(`${"\u{1F600}".repeat(MAX_LINE_LENGTH / 2)} [truncated]`);
  });
});

describe("truncateWithMetadata", () => {
  it.each(["head", "tail"] as const)("reports empty %s input as untruncated", (direction) => {
    for (const budget of [{}, { maxBytes: 0 }, { maxLines: 0 }]) {
      expect(truncateWithMetadata("", direction, budget)).toEqual({
        text: "",
        truncated: false,
        originalBytes: 0,
        keptBytes: 0,
      });
    }
  });

  it.each([
    ["head", "abc"],
    ["tail", "abc"],
    ["head", "\n"],
    ["tail", "\n"],
    ["tail", "a\nb\n"],
  ] as const)("keeps nothing from %s %j with a zero byte budget", (direction, text) => {
    expect(truncateWithMetadata(text, direction, { maxBytes: 0 })).toEqual({
      text: "",
      truncated: true,
      originalBytes: Buffer.byteLength(text, "utf8"),
      keptBytes: 0,
    });
  });

  it.each(["head", "tail"] as const)("keeps nothing with a zero %s line budget", (direction) => {
    expect(truncateWithMetadata("one\ntwo", direction, { maxLines: 0 })).toEqual({
      text: "",
      truncated: true,
      originalBytes: 7,
      keptBytes: 0,
    });
  });

  it.each([
    ["head", "one\ntwo"],
    ["tail", "one\ntwo"],
    ["head", "one\ntwo\n"],
    ["tail", "one\ntwo\n"],
  ] as const)("keeps %s %j unchanged when the budget equals its size", (direction, text) => {
    const originalBytes = Buffer.byteLength(text, "utf8");
    expect(truncateWithMetadata(text, direction, { maxBytes: originalBytes })).toEqual({
      text,
      truncated: false,
      originalBytes,
      keptBytes: originalBytes,
    });
    const shorter = truncateWithMetadata(text, direction, { maxBytes: originalBytes - 1 });
    expect(shorter.truncated).toBe(true);
    expect(shorter.keptBytes).toBeLessThanOrEqual(originalBytes - 1);
  });

  it("budgets UTF-8 bytes rather than UTF-16 code units at multi-byte boundaries", () => {
    const text = "\u{1F600}\u{1F600}\n\u20AC\u20AC\n\u00E9\u00E9";
    expect(text.length).toBe(10);
    const cases = [
      ["tail", 11, "\u20AC\u20AC\n\u00E9\u00E9"],
      ["tail", 10, "\u00E9\u00E9"],
      ["tail", 3, ""],
      ["head", 15, "\u{1F600}\u{1F600}\n\u20AC\u20AC"],
      ["head", 14, "\u{1F600}\u{1F600}"],
      ["head", 7, ""],
    ] as const;
    for (const [direction, maxBytes, expected] of cases) {
      const result = truncateWithMetadata(text, direction, { maxBytes });
      expect(result).toEqual({
        text: expected,
        truncated: true,
        originalBytes: 20,
        keptBytes: Buffer.byteLength(expected, "utf8"),
      });
      expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
    }
  });

  it("reports line capping as truncation and keeps the output well-formed", () => {
    const line = `${"\u00E9".repeat(MAX_LINE_LENGTH - 1)}\u{1F600}`;
    const result = truncateWithMetadata(line, "head");
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe((MAX_LINE_LENGTH - 1) * 2 + 4);
    expect(result.keptBytes).toBe(Buffer.byteLength(result.text, "utf8"));
    expect(result.text.endsWith(" [truncated]")).toBe(true);
    expect(isWellFormedUtf16(result.text)).toBe(true);
  });

  it("defaults to the truncateHead and truncateTail budgets", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `line ${i}`).join("\n");
    expect(truncateWithMetadata(text, "head").text).toBe(truncateHead(text).output);
    expect(truncateWithMetadata(text, "tail").text).toBe(truncateTail(text).output);
  });

  it("treats Infinity as an unbounded budget", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `${i}`).join("\n");
    const result = truncateWithMetadata(text, "tail", { maxBytes: Infinity, maxLines: Infinity });
    expect(result.text).toBe(text);
    expect(result.truncated).toBe(false);
  });

  it.each([
    ["maxBytes", -1],
    ["maxBytes", Number.NaN],
    ["maxLines", -1],
    ["maxLines", Number.NaN],
  ] as const)("rejects %s %d", (name, value) => {
    expect(() => truncateWithMetadata("text", "tail", { [name]: value })).toThrow(
      new RangeError(
        `truncateWithMetadata ${name} must be a non-negative number or Infinity; received ${value}.`,
      ),
    );
  });
});
