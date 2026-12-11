import { describe, expect, it } from "vitest";

import {
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateOutputWithMetadata,
  truncateTail,
} from "#sandbox/runtime/truncate-output.js";

describe("truncateOutputWithMetadata", () => {
  it.each([-1, 1.5, NaN, Infinity])("rejects invalid byte budgets (%s)", (maxBytes) => {
    expect(() => truncateOutputWithMetadata("abc", maxBytes)).toThrow(RangeError);
  });

  it.each([
    { text: "", maxBytes: 0, output: "", originalBytes: 0, keptBytes: 0, truncated: false },
    { text: "a", maxBytes: 0, output: "", originalBytes: 1, keptBytes: 0, truncated: true },
    { text: "🌱a", maxBytes: 3, output: "", originalBytes: 5, keptBytes: 0, truncated: true },
    { text: "abc", maxBytes: 2, output: "ab", originalBytes: 3, keptBytes: 2, truncated: true },
  ])("handles $text with a $maxBytes-byte budget", ({ text, maxBytes, ...expected }) => {
    expect(truncateOutputWithMetadata(text, maxBytes)).toEqual(expected);
  });

  it.each([
    { maxBytes: 2, output: "a", keptBytes: 1, truncated: true },
    { maxBytes: 3, output: "aé", keptBytes: 3, truncated: true },
    { maxBytes: 5, output: "aé", keptBytes: 3, truncated: true },
    { maxBytes: 6, output: "aé界", keptBytes: 6, truncated: true },
    { maxBytes: 9, output: "aé界", keptBytes: 6, truncated: true },
    { maxBytes: 10, output: "aé界🌱", keptBytes: 10, truncated: true },
    { maxBytes: 11, output: "aé界🌱\n", keptBytes: 11, truncated: false },
    { maxBytes: 12, output: "aé界🌱\n", keptBytes: 11, truncated: false },
  ])("keeps whole UTF-8 code points with a $maxBytes-byte budget", ({ maxBytes, ...expected }) => {
    expect(truncateOutputWithMetadata("aé界🌱\n", maxBytes)).toEqual({
      ...expected,
      originalBytes: 11,
    });
  });
});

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
