import { describe, expect, it } from "vitest";

import {
  capLineLength,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateTail,
  truncateUtf8,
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

describe("capLineLength", () => {
  it("returns lines at the limit unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("does not split a surrogate pair at the length limit", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(capped.isWellFormed()).toBe(true);
  });

  it("keeps a surrogate pair that ends exactly at the length limit", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });
});

describe("truncateTail multi-byte lines", () => {
  it("keeps the output well-formed when a capped line ends in an emoji", () => {
    const result = truncateTail(`${"x".repeat(MAX_LINE_LENGTH - 1)}😀😀\nnext`);
    expect(result.lineTruncated).toBe(true);
    expect(result.output.isWellFormed()).toBe(true);
  });

  it("measures the byte budget in UTF-8 bytes rather than code units", () => {
    const line = "é".repeat(500);
    const lines = Array.from({ length: 60 }, () => line);
    const result = truncateTail(lines.join("\n"));
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(result.outputLines).toBe(Math.floor(MAX_OUTPUT_BYTES / 1001));
  });
});

describe("truncateUtf8", () => {
  it("returns text within the budget unchanged with exact metadata", () => {
    expect(truncateUtf8("héllo", 6)).toEqual({
      keptBytes: 6,
      originalBytes: 6,
      text: "héllo",
      truncated: false,
    });
  });

  it("reports empty input as untruncated even with a zero budget", () => {
    expect(truncateUtf8("", 0)).toEqual({
      keptBytes: 0,
      originalBytes: 0,
      text: "",
      truncated: false,
    });
    expect(truncateUtf8("", 0, "tail").truncated).toBe(false);
  });

  it("keeps nothing from non-empty input with a zero budget", () => {
    for (const direction of ["head", "tail"] as const) {
      expect(truncateUtf8("abc", 0, direction)).toEqual({
        keptBytes: 0,
        originalBytes: 3,
        text: "",
        truncated: true,
      });
    }
  });

  it("treats negative budgets as zero and floors fractional budgets", () => {
    expect(truncateUtf8("abc", -5)).toMatchObject({ keptBytes: 0, text: "", truncated: true });
    expect(truncateUtf8("abc", 2.9)).toMatchObject({ keptBytes: 2, text: "ab", truncated: true });
  });

  it("does not truncate with an infinite budget", () => {
    expect(truncateUtf8("abc", Number.POSITIVE_INFINITY)).toMatchObject({
      text: "abc",
      truncated: false,
    });
  });

  it("rejects a NaN budget with an actionable error", () => {
    expect(() => truncateUtf8("abc", Number.NaN)).toThrow(RangeError);
  });

  it.each([
    { label: "two-byte", char: "é", width: 2 },
    { label: "three-byte", char: "€", width: 3 },
    { label: "four-byte", char: "😀", width: 4 },
  ])("never splits a $label character from the head", ({ char, width }) => {
    const text = `a${char}b`;
    for (let budget = 1; budget < 1 + width; budget += 1) {
      expect(truncateUtf8(text, budget)).toEqual({
        keptBytes: 1,
        originalBytes: width + 2,
        text: "a",
        truncated: true,
      });
    }
    expect(truncateUtf8(text, 1 + width)).toEqual({
      keptBytes: 1 + width,
      originalBytes: width + 2,
      text: `a${char}`,
      truncated: true,
    });
  });

  it.each([
    { label: "two-byte", char: "é", width: 2 },
    { label: "three-byte", char: "€", width: 3 },
    { label: "four-byte", char: "😀", width: 4 },
  ])("never splits a $label character from the tail", ({ char, width }) => {
    const text = `a${char}b`;
    for (let budget = 1; budget < 1 + width; budget += 1) {
      expect(truncateUtf8(text, budget, "tail")).toEqual({
        keptBytes: 1,
        originalBytes: width + 2,
        text: "b",
        truncated: true,
      });
    }
    expect(truncateUtf8(text, 1 + width, "tail")).toEqual({
      keptBytes: 1 + width,
      originalBytes: width + 2,
      text: `${char}b`,
      truncated: true,
    });
  });

  it("keeps whole code points in a run of three-byte characters", () => {
    const text = "日本語テキスト";
    const head = truncateUtf8(text, 10);
    expect(head.text).toBe("日本語");
    expect(head.keptBytes).toBe(9);
    const tail = truncateUtf8(text, 10, "tail");
    expect(tail.text).toBe("キスト");
    expect(tail.keptBytes).toBe(9);
  });

  it("counts lone surrogates as three-byte replacement characters", () => {
    const text = "a\ud800b";
    expect(Buffer.byteLength(text, "utf8")).toBe(5);
    expect(truncateUtf8(text, 3)).toMatchObject({ keptBytes: 1, originalBytes: 5, text: "a" });
    expect(truncateUtf8(text, 4)).toMatchObject({ keptBytes: 4, text: "a\ud800" });
    expect(truncateUtf8("a\udc00b", 4, "tail")).toMatchObject({ keptBytes: 4, text: "\udc00b" });
  });

  it("reports kept bytes that match the UTF-8 length of the kept text", () => {
    const text = "aé€😀".repeat(50);
    for (const direction of ["head", "tail"] as const) {
      for (let budget = 0; budget <= 60; budget += 1) {
        const result = truncateUtf8(text, budget, direction);
        expect(result.keptBytes).toBe(Buffer.byteLength(result.text, "utf8"));
        expect(result.keptBytes).toBeLessThanOrEqual(budget);
        expect(result.keptBytes).toBeGreaterThan(budget - 4);
        expect(result.text.isWellFormed()).toBe(true);
        expect(
          direction === "head" ? text.startsWith(result.text) : text.endsWith(result.text),
        ).toBe(true);
      }
    }
  });
});
