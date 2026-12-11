import { describe, expect, it } from "vitest";

import {
  capLineLength,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateTail,
  truncateWithMetadata,
  type TruncationDirection,
} from "#sandbox/runtime/truncate-output.js";

const DIRECTIONS: readonly TruncationDirection[] = ["head", "tail"];

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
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
  it("does not split a surrogate pair at the line cap", () => {
    const capped = capLineLength("a" + "\u{1F600}".repeat(MAX_LINE_LENGTH));
    expect(capped).not.toContain("\uFFFD");
    expect(capped.endsWith("\u{1F600} [truncated]")).toBe(true);
    expect(capped.length).toBe(MAX_LINE_LENGTH - 1 + " [truncated]".length);
    expect(Buffer.from(capped, "utf8").toString("utf8")).toBe(capped);
  });

  it("keeps the full cap when the boundary falls between code points", () => {
    const capped = capLineLength("\u{1F600}".repeat(MAX_LINE_LENGTH));
    expect(capped.length).toBe(MAX_LINE_LENGTH + " [truncated]".length);
  });

  it("returns a line exactly at the cap unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });
});

describe("truncateWithMetadata", () => {
  describe.each(DIRECTIONS)("%s", (direction) => {
    it("reports no truncation for empty input at any budget", () => {
      for (const maxBytes of [0, 1, MAX_OUTPUT_BYTES]) {
        expect(truncateWithMetadata("", { direction, maxBytes })).toEqual({
          text: "",
          truncated: false,
          originalBytes: 0,
          keptBytes: 0,
        });
      }
    });

    it("keeps nothing with a zero budget", () => {
      expect(truncateWithMetadata("a\nb\n", { direction, maxBytes: 0 })).toEqual({
        text: "",
        truncated: true,
        originalBytes: 4,
        keptBytes: 0,
      });
    });

    it("drops a lone multi-byte character larger than the budget", () => {
      for (const char of ["\u00e9", "\u20ac", "\u{1F600}"]) {
        expect(truncateWithMetadata(char, { direction, maxBytes: utf8Bytes(char) - 1 })).toEqual({
          text: "",
          truncated: true,
          originalBytes: utf8Bytes(char),
          keptBytes: 0,
        });
      }
    });

    it("returns text that fits the budget unchanged", () => {
      const text = "caf\u00e9 \u20ac \u{1F600}\nline two\n";
      expect(truncateWithMetadata(text, { direction, maxBytes: utf8Bytes(text) })).toEqual({
        text,
        truncated: false,
        originalBytes: utf8Bytes(text),
        keptBytes: utf8Bytes(text),
      });
    });

    it("never splits a UTF-8 character and keeps the longest valid slice", () => {
      const text = "a\u00e9\u20ac\u{1F600}b\u{1F600}\u20ac\u00e9c";
      const codePoints = Array.from(text);
      for (let maxBytes = 0; maxBytes <= utf8Bytes(text); maxBytes += 1) {
        const result = truncateWithMetadata(text, { direction, maxBytes });
        expect(result.text).not.toContain("\uFFFD");
        expect(result.keptBytes).toBe(utf8Bytes(result.text));
        expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.originalBytes).toBe(utf8Bytes(text));
        expect(result.truncated).toBe(result.text !== text);
        const keptCount = Array.from(result.text).length;
        if (direction === "head") {
          expect(text.startsWith(result.text)).toBe(true);
        } else {
          expect(text.endsWith(result.text)).toBe(true);
        }
        const next =
          direction === "head"
            ? codePoints[keptCount]
            : codePoints[codePoints.length - keptCount - 1];
        if (next !== undefined) {
          expect(result.keptBytes + utf8Bytes(next)).toBeGreaterThan(maxBytes);
        }
      }
    });

    it("rejects budgets that are not non-negative integers", () => {
      for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => truncateWithMetadata("abc", { direction, maxBytes })).toThrow(RangeError);
      }
    });

    it("counts a line-length cap as truncation even when bytes fit", () => {
      const text = "x".repeat(MAX_LINE_LENGTH + 1);
      const result = truncateWithMetadata(text, { direction, maxBytes: utf8Bytes(text) * 2 });
      expect(result.truncated).toBe(true);
      expect(result.text).toBe(capLineLength(text));
      expect(result.originalBytes).toBe(MAX_LINE_LENGTH + 1);
      expect(result.keptBytes).toBe(utf8Bytes(result.text));
    });
  });

  it("defaults to head with the shared byte budget", () => {
    const text = Array.from({ length: 200 }, (_, i) => `${i}: ${"x".repeat(490)}`).join("\n");
    const result = truncateWithMetadata(text);
    expect(result.text).toBe(truncateHead(text).output);
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(utf8Bytes(text));
    expect(result.keptBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it("matches truncateTail output under the default budget", () => {
    const text =
      Array.from({ length: 200 }, (_, i) => `${i}: ${"\u20ac".repeat(160)}`).join("\n") + "\n";
    const result = truncateWithMetadata(text, { direction: "tail" });
    expect(result.text).toBe(truncateTail(text).output);
    expect(result.text.endsWith("\n")).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.keptBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it("drops whole lines before slicing bytes", () => {
    expect(truncateWithMetadata("aaa\nbbb\nccc", { maxBytes: 8 })).toEqual({
      text: "aaa\nbbb",
      truncated: true,
      originalBytes: 11,
      keptBytes: 7,
    });
    expect(truncateWithMetadata("aaa\nbbb\nccc", { direction: "tail", maxBytes: 8 })).toEqual({
      text: "bbb\nccc",
      truncated: true,
      originalBytes: 11,
      keptBytes: 7,
    });
  });

  it("byte-slices a single line larger than the budget", () => {
    expect(truncateWithMetadata("abcdef", { maxBytes: 3 }).text).toBe("abc");
    expect(truncateWithMetadata("abcdef", { direction: "tail", maxBytes: 3 }).text).toBe("def");
  });

  it("applies the line-count cap regardless of byte budget", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 1 }, () => "x").join("\n");
    const result = truncateWithMetadata(text, { maxBytes: utf8Bytes(text) });
    expect(result.truncated).toBe(true);
    expect(result.text.split("\n")).toHaveLength(MAX_OUTPUT_LINES);
  });

  it("measures lone surrogates as replacement bytes consistently", () => {
    const text = "a\uD800b";
    expect(truncateWithMetadata(text, { maxBytes: 64 })).toEqual({
      text,
      truncated: false,
      originalBytes: 5,
      keptBytes: 5,
    });
  });
});
