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
  it.each([
    {
      name: "empty input with no budget",
      text: "",
      budget: 0,
      output: "",
      truncated: false,
      originalBytes: 0,
      keptBytes: 0,
    },
    {
      name: "nonempty input with no budget",
      text: "x",
      budget: 0,
      output: "",
      truncated: true,
      originalBytes: 1,
      keptBytes: 0,
    },
    {
      name: "exact fit",
      text: "é中😀",
      budget: 9,
      output: "é中😀",
      truncated: false,
      originalBytes: 9,
      keptBytes: 9,
    },
    {
      name: "inside a two-byte code point",
      text: "éa",
      budget: 1,
      output: "",
      truncated: true,
      originalBytes: 3,
      keptBytes: 0,
    },
    {
      name: "inside a three-byte code point",
      text: "é中a",
      budget: 4,
      output: "é",
      truncated: true,
      originalBytes: 6,
      keptBytes: 2,
    },
    {
      name: "inside a four-byte code point",
      text: "é中😀a",
      budget: 8,
      output: "é中",
      truncated: true,
      originalBytes: 10,
      keptBytes: 5,
    },
    {
      name: "a leading BOM and newline in the retained prefix",
      text: "\uFEFFa\n😀",
      budget: 5,
      output: "\uFEFFa\n",
      truncated: true,
      originalBytes: 9,
      keptBytes: 5,
    },
    {
      name: "after a four-byte code point",
      text: "é中😀a",
      budget: 9,
      output: "é中😀",
      truncated: true,
      originalBytes: 10,
      keptBytes: 9,
    },
  ])(
    "reports exact UTF-8 byte counts for $name",
    ({ text, budget, output, truncated, originalBytes, keptBytes }) => {
      expect(truncateOutputWithMetadata(text, budget)).toEqual({
        output,
        truncated,
        originalBytes,
        keptBytes,
      });
    },
  );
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
