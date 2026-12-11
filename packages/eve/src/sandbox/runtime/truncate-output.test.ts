import { describe, expect, it } from "vitest";

import {
  capLineLength,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateOutput,
  truncateTail,
} from "#sandbox/runtime/truncate-output.js";

const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");

function expectWellFormed(value: string) {
  expect(value).not.toContain("\uFFFD");
  expect(value.isWellFormed()).toBe(true);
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
  it("leaves lines at the limit unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("does not split a surrogate pair at the limit", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expectWellFormed(capped);
  });

  it("keeps a surrogate pair that ends exactly at the limit", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });

  it("keeps whole BMP multi-byte characters by code unit count", () => {
    const capped = capLineLength("é".repeat(MAX_LINE_LENGTH + 1));
    expect(capped).toBe(`${"é".repeat(MAX_LINE_LENGTH)} [truncated]`);
  });
});

describe("truncateOutput", () => {
  it("reports empty input as untruncated", () => {
    expect(truncateOutput("", { direction: "tail" })).toEqual({
      keptBytes: 0,
      originalBytes: 0,
      output: "",
      truncated: false,
    });
  });

  it("reports empty input as untruncated with a zero budget", () => {
    expect(truncateOutput("", { direction: "head", maxBytes: 0 })).toEqual({
      keptBytes: 0,
      originalBytes: 0,
      output: "",
      truncated: false,
    });
  });

  it.each(["head", "tail"] as const)("keeps nothing with a zero budget (%s)", (direction) => {
    expect(truncateOutput("abc\ndef\n", { direction, maxBytes: 0 })).toEqual({
      keptBytes: 0,
      originalBytes: 8,
      output: "",
      truncated: true,
    });
  });

  it("returns small output unchanged with byte counts", () => {
    const text = "héllo\nwörld\n";
    expect(truncateOutput(text, { direction: "tail" })).toEqual({
      keptBytes: utf8Bytes(text),
      originalBytes: utf8Bytes(text),
      output: text,
      truncated: false,
    });
  });

  it.each([
    ["short", "line 1\nline 2\nline 3"],
    ["trailing newline", "a\nb\n"],
    ["only newlines", "\n\n\n"],
    [
      "over line count",
      Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `l${i}`).join("\n"),
    ],
    ["over bytes", Array.from({ length: 200 }, (_, i) => `${i}: ${"x".repeat(490)}`).join("\n")],
    ["long line", `a\n${"y".repeat(MAX_LINE_LENGTH + 5)}\nb`],
  ])("matches truncateHead and truncateTail at the default budget: %s", (_name, text) => {
    const head = truncateOutput(text, { direction: "head" });
    const tail = truncateOutput(text, { direction: "tail" });
    const legacyHead = truncateHead(text);
    const legacyTail = truncateTail(text);
    expect(head.output).toBe(legacyHead.output);
    expect(tail.output).toBe(legacyTail.output);
    expect(head.truncated).toBe(legacyHead.truncated || legacyHead.lineTruncated);
    expect(tail.truncated).toBe(legacyTail.truncated || legacyTail.lineTruncated);
    expect(head.keptBytes).toBe(utf8Bytes(head.output));
    expect(tail.keptBytes).toBe(utf8Bytes(tail.output));
    expect(head.originalBytes).toBe(utf8Bytes(text));
  });

  it("reports line-length capping as truncation", () => {
    const text = "z".repeat(MAX_LINE_LENGTH + 100);
    const result = truncateOutput(text, { direction: "head" });
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(MAX_LINE_LENGTH + 100);
    expect(result.keptBytes).toBe(utf8Bytes(result.output));
    expect(result.output.endsWith(" [truncated]")).toBe(true);
  });

  it("drops whole lines before cutting bytes", () => {
    expect(truncateOutput("aaaa\nbbbb\ncccc\n", { direction: "tail", maxBytes: 10 })).toEqual({
      keptBytes: 10,
      originalBytes: 15,
      output: "bbbb\ncccc\n",
      truncated: true,
    });
    expect(truncateOutput("aaaa\nbbbb\ncccc\n", { direction: "head", maxBytes: 10 })).toEqual({
      keptBytes: 9,
      originalBytes: 15,
      output: "aaaa\nbbbb",
      truncated: true,
    });
  });

  it("cuts inside a single line that exceeds a small budget", () => {
    expect(truncateOutput("abcdefgh", { direction: "head", maxBytes: 3 }).output).toBe("abc");
    expect(truncateOutput("abcdefgh", { direction: "tail", maxBytes: 3 }).output).toBe("fgh");
  });

  it.each([
    ["two-byte", "é"],
    ["three-byte", "€"],
    ["four-byte", "😀"],
  ])("never splits a %s UTF-8 sequence at any budget", (_name, char) => {
    const text = char.repeat(5);
    const charBytes = utf8Bytes(char);
    for (let maxBytes = 0; maxBytes <= utf8Bytes(text) + 1; maxBytes++) {
      for (const direction of ["head", "tail"] as const) {
        const result = truncateOutput(text, { direction, maxBytes });
        const whole = Math.min(5, Math.floor(maxBytes / charBytes));
        expect(result.output).toBe(char.repeat(whole));
        expect(result.keptBytes).toBe(whole * charBytes);
        expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.truncated).toBe(whole < 5);
        expectWellFormed(result.output);
      }
    }
  });

  it("keeps a mixed-width tail on a code point boundary", () => {
    const result = truncateOutput("a€😀é", { direction: "tail", maxBytes: 5 });
    expect(result).toEqual({ keptBytes: 2, originalBytes: 10, output: "é", truncated: true });
  });

  it("keeps a mixed-width head on a code point boundary", () => {
    const result = truncateOutput("a€😀é", { direction: "head", maxBytes: 7 });
    expect(result).toEqual({ keptBytes: 4, originalBytes: 10, output: "a€", truncated: true });
  });

  it("counts lone surrogates as replacement characters", () => {
    const result = truncateOutput("\ud83d", { direction: "tail" });
    expect(result.originalBytes).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("stays within the default byte budget for multi-byte output", () => {
    const text = Array.from({ length: 400 }, () => "😀".repeat(100)).join("\n");
    for (const direction of ["head", "tail"] as const) {
      const result = truncateOutput(text, { direction });
      expect(result.truncated).toBe(true);
      expect(result.keptBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
      expect(result.keptBytes).toBe(utf8Bytes(result.output));
      expect(result.originalBytes).toBe(utf8Bytes(text));
      expectWellFormed(result.output);
    }
  });

  it("applies only the line limit with an infinite budget", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES }, () => "x".repeat(100)).join("\n");
    const result = truncateOutput(text, { direction: "tail", maxBytes: Infinity });
    expect(result.truncated).toBe(false);
    expect(result.output).toBe(text);
    expect(result.keptBytes).toBeGreaterThan(MAX_OUTPUT_BYTES);
  });

  it("floors fractional budgets", () => {
    expect(truncateOutput("abcdef", { direction: "head", maxBytes: 2.9 }).output).toBe("ab");
  });

  it.each([-1, Number.NaN])("rejects an invalid budget: %s", (maxBytes) => {
    expect(() => truncateOutput("abc", { direction: "head", maxBytes })).toThrow(RangeError);
  });
});
