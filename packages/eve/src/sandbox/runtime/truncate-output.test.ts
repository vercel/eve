import { describe, expect, it } from "vitest";

import {
  capLineLength,
  formatHeadTailSlices,
  HEAD_OUTPUT_LINES,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  TAIL_OUTPUT_LINES,
  truncateHead,
  truncateHeadTail,
  truncateTail,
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

  it("never splits surrogate pairs or grapheme clusters when capping line length", () => {
    const boundaryEmoji = "a".repeat(MAX_LINE_LENGTH - 1) + "😀tail";
    const capped = capLineLength(boundaryEmoji);
    expect(capped).toBe("a".repeat(MAX_LINE_LENGTH - 1) + " [truncated]");
    expect(capped.isWellFormed()).toBe(true);

    const familyEmoji = "a".repeat(MAX_LINE_LENGTH - 3) + "👨‍👩‍👧‍👦tail";
    const cappedFamily = capLineLength(familyEmoji);
    expect(cappedFamily).toBe("a".repeat(MAX_LINE_LENGTH - 3) + " [truncated]");
    expect(cappedFamily.isWellFormed()).toBe(true);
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

describe("truncateHeadTail", () => {
  it("returns small text unchanged without a middle divider", () => {
    const result = truncateHeadTail("line 1\nline 2\nline 3\n");
    expect(result.truncated).toBe(false);
    expect(result.output).toBe("line 1\nline 2\nline 3\n");
    expect(result.totalLines).toBe(3);
  });

  it("preserves both leading and trailing lines with an omission divider on line overflow", () => {
    const total = MAX_OUTPUT_LINES + 500;
    const lines = Array.from({ length: total }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const result = truncateHeadTail(lines);
    expect(result.truncated).toBe(true);
    expect(result.headLines).toBe(HEAD_OUTPUT_LINES);
    expect(result.tailLines).toBe(TAIL_OUTPUT_LINES);
    expect(result.output.startsWith("line 1\n")).toBe(true);
    expect(result.output).toContain(`... [${total - MAX_OUTPUT_LINES} lines omitted] ...`);
    expect(result.output.endsWith(`line ${total}\n`)).toBe(true);
    expect(result.output).not.toContain(`line ${HEAD_OUTPUT_LINES + 1}\n`);
  });

  it("preserves both head and tail within MAX_OUTPUT_BYTES on byte overflow", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i}: ${"x".repeat(490)}`).join("\n");
    const result = truncateHeadTail(lines);
    expect(result.truncated).toBe(true);
    expect(result.output).toContain("0: ");
    expect(result.output).toContain("199: ");
    expect(result.output).toContain("lines omitted");
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(MAX_OUTPUT_BYTES + 128);
  });
});

describe("formatHeadTailSlices", () => {
  it("trims partial boundary lines when assembling byte-sliced head and tail buffers", () => {
    const result = formatHeadTailSlices({
      headText: "first\nsecond\npartial-he",
      tailText: "ad-frag\npenultimate\nlast\n",
      trimPartialBoundaries: true,
    });
    expect(result.truncated).toBe(true);
    expect(result.output).toBe(
      "first\nsecond\n... [middle output omitted] ...\npenultimate\nlast\n",
    );
  });
});
