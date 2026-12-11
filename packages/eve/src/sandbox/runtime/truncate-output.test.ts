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
      name: "empty input with a zero budget",
      text: "",
      budget: 0,
      output: "",
      originalBytes: 0,
      keptBytes: 0,
      truncated: false,
    },
    {
      name: "nonempty input with a zero budget",
      text: "x",
      budget: 0,
      output: "",
      originalBytes: 1,
      keptBytes: 0,
      truncated: true,
    },
    {
      name: "no complete leading code point fits",
      text: "🙂x",
      budget: 3,
      output: "",
      originalBytes: 5,
      keptBytes: 0,
      truncated: true,
    },
    {
      name: "inside a two-byte character",
      text: "aé€🙂z",
      budget: 2,
      output: "a",
      originalBytes: 11,
      keptBytes: 1,
      truncated: true,
    },
    {
      name: "inside a three-byte character",
      text: "aé€🙂z",
      budget: 5,
      output: "aé",
      originalBytes: 11,
      keptBytes: 3,
      truncated: true,
    },
    {
      name: "inside a four-byte character",
      text: "aé€🙂z",
      budget: 9,
      output: "aé€",
      originalBytes: 11,
      keptBytes: 6,
      truncated: true,
    },
    {
      name: "after a four-byte character",
      text: "aé€🙂z",
      budget: 10,
      output: "aé€🙂",
      originalBytes: 11,
      keptBytes: 10,
      truncated: true,
    },
    {
      name: "the whole input fits exactly",
      text: "aé€🙂z",
      budget: 11,
      output: "aé€🙂z",
      originalBytes: 11,
      keptBytes: 11,
      truncated: false,
    },
  ])(
    "reports text and bytes for $name",
    ({ text, budget, output, originalBytes, keptBytes, truncated }) => {
      expect(truncateOutputWithMetadata(text, budget)).toEqual({
        output,
        originalBytes,
        keptBytes,
        truncated,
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
