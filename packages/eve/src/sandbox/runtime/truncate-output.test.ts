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

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const isWellFormedUtf16 = (text: string) => Buffer.from(text, "utf8").toString("utf8") === text;
const MIXED_WIDTHS = "aé€😀";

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
  it("leaves a line of exactly the max length unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("does not split a surrogate pair at the cap", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}${"😀".repeat(4)}`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(isWellFormedUtf16(capped)).toBe(true);
  });

  it("keeps a surrogate pair that ends exactly at the cap", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });
});

describe("truncateWithMetadata", () => {
  it.each(["head", "tail"] as const)("reports empty %s input as untruncated", (direction) => {
    for (const maxBytes of [0, 1, MAX_OUTPUT_BYTES]) {
      expect(truncateWithMetadata("", { direction, maxBytes })).toEqual({
        keptBytes: 0,
        originalBytes: 0,
        text: "",
        truncated: false,
      });
    }
  });

  it.each(["head", "tail"] as const)("keeps nothing from %s with a zero budget", (direction) => {
    expect(truncateWithMetadata("héllo\nworld\n", { direction, maxBytes: 0 })).toEqual({
      keptBytes: 0,
      originalBytes: 13,
      text: "",
      truncated: true,
    });
  });

  it("counts UTF-8 bytes rather than UTF-16 code units", () => {
    expect(truncateWithMetadata("héllo 😀")).toEqual({
      keptBytes: 11,
      originalBytes: 11,
      text: "héllo 😀",
      truncated: false,
    });
  });

  it("keeps text whose size equals the budget", () => {
    expect(truncateWithMetadata(MIXED_WIDTHS, { maxBytes: 10 })).toMatchObject({
      keptBytes: 10,
      text: MIXED_WIDTHS,
      truncated: false,
    });
  });

  it.each([
    ["head", 0, ""],
    ["head", 1, "a"],
    ["head", 2, "a"],
    ["head", 3, "aé"],
    ["head", 5, "aé"],
    ["head", 6, "aé€"],
    ["head", 9, "aé€"],
    ["tail", 3, ""],
    ["tail", 4, "😀"],
    ["tail", 6, "😀"],
    ["tail", 7, "€😀"],
    ["tail", 8, "€😀"],
    ["tail", 9, "é€😀"],
  ] as const)("cuts %s at a code point boundary with %i bytes", (direction, maxBytes, text) => {
    expect(truncateWithMetadata(MIXED_WIDTHS, { direction, maxBytes })).toEqual({
      keptBytes: bytes(text),
      originalBytes: 10,
      text,
      truncated: true,
    });
  });

  it.each(["head", "tail"] as const)(
    "keeps the largest well-formed %s slice for every budget",
    (direction) => {
      const input = `${MIXED_WIDTHS}${MIXED_WIDTHS}`;
      const codePoints = Array.from(input);
      for (let maxBytes = 0; maxBytes <= bytes(input); maxBytes++) {
        const result = truncateWithMetadata(input, { direction, maxBytes });
        const kept = Array.from(result.text);
        const nextCodePoint =
          direction === "head"
            ? codePoints[kept.length]
            : codePoints[codePoints.length - kept.length - 1];
        expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.keptBytes).toBe(bytes(result.text));
        expect(isWellFormedUtf16(result.text)).toBe(true);
        expect(
          direction === "head" ? input.startsWith(result.text) : input.endsWith(result.text),
        ).toBe(true);
        if (nextCodePoint !== undefined) {
          expect(result.keptBytes + bytes(nextCodePoint)).toBeGreaterThan(maxBytes);
        }
      }
    },
  );

  it("prefers whole lines before cutting inside one", () => {
    const text = "line1\nline2\nline3\n";
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 12 })).toMatchObject({
      keptBytes: 12,
      text: "line2\nline3\n",
    });
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 12 })).toMatchObject({
      keptBytes: 11,
      text: "line1\nline2",
    });
  });

  it("cuts a single over-budget line without splitting a code point", () => {
    expect(truncateWithMetadata("ééé", { direction: "head", maxBytes: 3 }).text).toBe("é");
    expect(truncateWithMetadata("ééé", { direction: "tail", maxBytes: 5 }).text).toBe("éé");
  });

  it("reports line capping as truncation even under the byte budget", () => {
    const result = truncateWithMetadata("x".repeat(MAX_LINE_LENGTH + 1));
    expect(result).toEqual({
      keptBytes: MAX_LINE_LENGTH + " [truncated]".length,
      originalBytes: MAX_LINE_LENGTH + 1,
      text: `${"x".repeat(MAX_LINE_LENGTH)} [truncated]`,
      truncated: true,
    });
  });

  it("floors fractional budgets and treats Infinity as unbounded bytes", () => {
    expect(truncateWithMetadata("abc", { direction: "head", maxBytes: 2.9 }).text).toBe("ab");
    const wide = Array.from({ length: 100 }, () => "€".repeat(1000)).join("\n");
    expect(bytes(wide)).toBeGreaterThan(MAX_OUTPUT_BYTES);
    expect(truncateWithMetadata(wide, { maxBytes: Number.POSITIVE_INFINITY })).toMatchObject({
      text: wide,
      truncated: false,
    });
  });

  it.each([-1, Number.NaN])("rejects a %d byte budget", (maxBytes) => {
    expect(() => truncateWithMetadata("abc", { maxBytes })).toThrow(RangeError);
  });

  it("matches truncateHead and truncateTail at the default budget", () => {
    const inputs = [
      "small\n",
      Array.from({ length: MAX_OUTPUT_LINES + 50 }, (_, i) => `line ${i}`).join("\n"),
      Array.from({ length: 60 }, (_, i) => `${i}: ${"€".repeat(400)}`).join("\n"),
    ];
    for (const text of inputs) {
      expect(truncateWithMetadata(text, { direction: "head" }).text).toBe(
        truncateHead(text).output,
      );
      expect(truncateWithMetadata(text).text).toBe(truncateTail(text).output);
      expect(truncateWithMetadata(text).originalBytes).toBe(bytes(text));
    }
  });
});
