import { describe, expect, it } from "vitest";

import {
  capLineLength,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateTail,
  truncateUtf8Bytes,
} from "#sandbox/runtime/truncate-output.js";

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");
const isWellFormed = (text: string) => Buffer.from(text, "utf8").toString("utf8") === text;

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

describe("truncateHead and truncateTail with multi-byte text", () => {
  it.each([
    ["truncateHead", truncateHead],
    ["truncateTail", truncateTail],
  ] as const)("%s budgets UTF-8 bytes rather than UTF-16 code units", (_name, truncate) => {
    const lines = Array.from({ length: 100 }, (_, i) => `${i}:${"€".repeat(490)}`);
    const result = truncate(lines.join("\n"));
    expect(result.truncated).toBe(true);
    expect(utf8Bytes(result.output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(result.output.split("\n").every((line) => lines.includes(line))).toBe(true);
  });

  it.each([
    ["truncateHead", truncateHead],
    ["truncateTail", truncateTail],
  ] as const)("%s never emits a lone surrogate when capping an emoji line", (_name, truncate) => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}${"😀".repeat(10)}`;
    const result = truncate(line);
    expect(result.lineTruncated).toBe(true);
    expect(isWellFormed(result.output)).toBe(true);
  });

  it("preserves a lone newline", () => {
    expect(truncateTail("\n")).toMatchObject({ output: "\n", totalLines: 1, truncated: false });
    expect(truncateHead("\n")).toMatchObject({ output: "\n", totalLines: 1, truncated: false });
  });

  it("drops the trailing newline only when truncateHead cuts the tail", () => {
    const text = `${Array.from({ length: MAX_OUTPUT_LINES + 1 }, (_, i) => `l${i}`).join("\n")}\n`;
    expect(truncateHead(text).output.endsWith("\n")).toBe(false);
    expect(truncateTail(text).output.endsWith("\n")).toBe(true);
  });
});

describe("capLineLength", () => {
  it("returns lines at the limit unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("cuts ASCII lines exactly at the limit", () => {
    const capped = capLineLength("x".repeat(MAX_LINE_LENGTH + 1));
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH)} [truncated]`);
  });

  it("backs off one code unit instead of splitting a surrogate pair", () => {
    const capped = capLineLength(`${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(isWellFormed(capped)).toBe(true);
  });

  it("keeps a surrogate pair that ends exactly at the limit", () => {
    const prefix = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀`;
    expect(capLineLength(`${prefix}tail`)).toBe(`${prefix} [truncated]`);
  });
});

describe("truncateUtf8Bytes", () => {
  it("returns text within budget unchanged with byte metadata", () => {
    expect(truncateUtf8Bytes("héllo", 10)).toEqual({
      keptBytes: 6,
      originalBytes: 6,
      text: "héllo",
      truncated: false,
    });
  });

  it("treats a budget equal to the byte length as untruncated", () => {
    expect(truncateUtf8Bytes("€€", 6, "tail")).toEqual({
      keptBytes: 6,
      originalBytes: 6,
      text: "€€",
      truncated: false,
    });
  });

  it.each(["head", "tail"] as const)("handles empty input with a zero budget (%s)", (direction) => {
    expect(truncateUtf8Bytes("", 0, direction)).toEqual({
      keptBytes: 0,
      originalBytes: 0,
      text: "",
      truncated: false,
    });
  });

  it.each(["head", "tail"] as const)("keeps nothing with a zero budget (%s)", (direction) => {
    expect(truncateUtf8Bytes("a😀", 0, direction)).toEqual({
      keptBytes: 0,
      originalBytes: 5,
      text: "",
      truncated: true,
    });
  });

  it("defaults to keeping the head", () => {
    expect(truncateUtf8Bytes("abcdef", 3).text).toBe("abc");
    expect(truncateUtf8Bytes("abcdef", 3, "tail").text).toBe("def");
  });

  it("drops a code point that would straddle the budget", () => {
    expect(truncateUtf8Bytes("a😀b", 4)).toMatchObject({ keptBytes: 1, text: "a" });
    expect(truncateUtf8Bytes("a😀b", 5)).toMatchObject({ keptBytes: 5, text: "a😀" });
    expect(truncateUtf8Bytes("a😀b", 4, "tail")).toMatchObject({ keptBytes: 1, text: "b" });
    expect(truncateUtf8Bytes("a😀b", 5, "tail")).toMatchObject({ keptBytes: 5, text: "😀b" });
  });

  const mixed = "aé€😀b👩‍💻z\n漢字";

  it.each(["head", "tail"] as const)(
    "keeps the longest well-formed slice for every budget (%s)",
    (direction) => {
      const total = utf8Bytes(mixed);
      for (let budget = 0; budget <= total + 1; budget++) {
        const result = truncateUtf8Bytes(mixed, budget, direction);
        expect(result.originalBytes).toBe(total);
        expect(result.keptBytes).toBe(utf8Bytes(result.text));
        expect(result.keptBytes).toBeLessThanOrEqual(budget);
        expect(result.truncated).toBe(budget < total);
        expect(isWellFormed(result.text)).toBe(true);
        if (direction === "head") {
          expect(mixed.startsWith(result.text)).toBe(true);
        } else {
          expect(mixed.endsWith(result.text)).toBe(true);
        }
        const next =
          direction === "head"
            ? Array.from(mixed.slice(result.text.length))[0]
            : Array.from(mixed.slice(0, mixed.length - result.text.length)).at(-1);
        if (next !== undefined) {
          expect(result.keptBytes + utf8Bytes(next)).toBeGreaterThan(budget);
        }
      }
    },
  );

  it.each(["head", "tail"] as const)(
    "counts lone surrogates as three bytes like Buffer.byteLength (%s)",
    (direction) => {
      const text = "\ud83dx\ude00";
      const result = truncateUtf8Bytes(text, 4, direction);
      expect(result.originalBytes).toBe(utf8Bytes(text));
      expect(result.keptBytes).toBe(4);
      expect(result.text).toBe(direction === "head" ? "\ud83dx" : "x\ude00");
    },
  );

  it("floors fractional budgets", () => {
    expect(truncateUtf8Bytes("abc", 2.9)).toMatchObject({ keptBytes: 2, text: "ab" });
  });

  it("accepts an infinite budget", () => {
    expect(truncateUtf8Bytes("abc", Number.POSITIVE_INFINITY).truncated).toBe(false);
  });

  it.each([-1, Number.NaN, Number.NEGATIVE_INFINITY])("rejects a %s budget", (budget) => {
    expect(() => truncateUtf8Bytes("abc", budget)).toThrow(RangeError);
  });

  it("only scans as far as the budget for large inputs", () => {
    const text = "€".repeat(1_000_000);
    const head = truncateUtf8Bytes(text, MAX_OUTPUT_BYTES);
    const tail = truncateUtf8Bytes(text, MAX_OUTPUT_BYTES, "tail");
    expect(head.keptBytes).toBe(MAX_OUTPUT_BYTES - (MAX_OUTPUT_BYTES % 3));
    expect(tail.text).toBe(head.text);
  });
});
