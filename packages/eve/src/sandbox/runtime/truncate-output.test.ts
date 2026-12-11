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

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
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
  it("returns lines at the limit unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("never splits a surrogate pair at the cap", () => {
    const line = `${"a".repeat(MAX_LINE_LENGTH - 1)}😀${"b".repeat(10)}`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"a".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(LONE_SURROGATE.test(capped)).toBe(false);
  });

  it("keeps a surrogate pair that ends exactly at the cap", () => {
    const line = `${"a".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"a".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });

  it("keeps truncateTail output well-formed for long emoji lines", () => {
    const result = truncateTail("😀".repeat(MAX_LINE_LENGTH));
    expect(result.lineTruncated).toBe(true);
    expect(LONE_SURROGATE.test(result.output)).toBe(false);
  });
});

describe("truncateWithMetadata", () => {
  it("reports empty input as untruncated for every budget and direction", () => {
    for (const direction of ["head", "tail"] as const) {
      for (const maxBytes of [0, 1, undefined]) {
        expect(truncateWithMetadata("", { direction, maxBytes })).toEqual({
          keptBytes: 0,
          originalBytes: 0,
          text: "",
          truncated: false,
        });
      }
    }
  });

  it("matches truncateTail and truncateHead text with default limits", () => {
    const lines = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `line ${i}`).join("\n");
    expect(truncateWithMetadata(lines).text).toBe(truncateTail(lines).output);
    expect(truncateWithMetadata(lines, { direction: "head" }).text).toBe(
      truncateHead(lines).output,
    );
  });

  it("reports UTF-8 byte counts rather than UTF-16 lengths", () => {
    const text = "héllo € 😀\n";
    expect(truncateWithMetadata(text)).toEqual({
      keptBytes: utf8Bytes(text),
      originalBytes: utf8Bytes(text),
      text,
      truncated: false,
    });
    expect(utf8Bytes(text)).toBeGreaterThan(text.length);
  });

  it("keeps nothing under a zero byte budget", () => {
    for (const direction of ["head", "tail"] as const) {
      for (const text of ["abc", "abc\n", "\n", "a\nb\n"]) {
        expect(truncateWithMetadata(text, { direction, maxBytes: 0 })).toEqual({
          keptBytes: 0,
          originalBytes: utf8Bytes(text),
          text: "",
          truncated: true,
        });
      }
    }
  });

  it("keeps nothing under a zero line budget", () => {
    expect(truncateWithMetadata("a\nb", { maxLines: 0 })).toEqual({
      keptBytes: 0,
      originalBytes: 3,
      text: "",
      truncated: true,
    });
  });

  it("keeps everything when the budget equals the input size", () => {
    for (const direction of ["head", "tail"] as const) {
      for (const text of ["a\nb", "a\nb\n", "€\n😀"]) {
        const result = truncateWithMetadata(text, { direction, maxBytes: utf8Bytes(text) });
        expect(result).toEqual({
          keptBytes: utf8Bytes(text),
          originalBytes: utf8Bytes(text),
          text,
          truncated: false,
        });
      }
    }
  });

  it("drops whole lines one byte under the input size", () => {
    expect(truncateWithMetadata("a\nb\n", { maxBytes: 3 })).toEqual({
      keptBytes: 2,
      originalBytes: 4,
      text: "b\n",
      truncated: true,
    });
    expect(truncateWithMetadata("a\nb\n", { direction: "head", maxBytes: 3 })).toEqual({
      keptBytes: 1,
      originalBytes: 4,
      text: "a",
      truncated: true,
    });
  });

  it("honors a custom line budget in both directions", () => {
    expect(truncateWithMetadata("a\nb\nc", { maxLines: 2 }).text).toBe("b\nc");
    expect(truncateWithMetadata("a\nb\nc", { direction: "head", maxLines: 2 }).text).toBe("a\nb");
  });

  it("cuts a single oversized line on a code point boundary", () => {
    const text = "a😀b";
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 4 }).text).toBe("a");
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 5 }).text).toBe("a😀");
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 2 }).text).toBe("b");
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 5 }).text).toBe("😀b");
    expect(truncateWithMetadata("😀", { direction: "head", maxBytes: 3 })).toEqual({
      keptBytes: 0,
      originalBytes: 4,
      text: "",
      truncated: true,
    });
  });

  it("reserves the trailing newline when cutting a tail line", () => {
    expect(truncateWithMetadata("€€€\n", { maxBytes: 7 })).toEqual({
      keptBytes: 7,
      originalBytes: 10,
      text: "€€\n",
      truncated: true,
    });
    expect(truncateWithMetadata("€\n", { maxBytes: 1 }).text).toBe("");
  });

  it("never exceeds the byte budget or emits replacement characters at any boundary", () => {
    const line = "aé€😀".repeat(4);
    const multiline = ["€€", "😀a", "é", "", "zz€"].join("\n");
    for (const text of [line, `${line}\n`, multiline, `${multiline}\n`]) {
      const originalBytes = utf8Bytes(text);
      for (const direction of ["head", "tail"] as const) {
        for (let maxBytes = 0; maxBytes <= originalBytes + 1; maxBytes++) {
          const result = truncateWithMetadata(text, { direction, maxBytes });
          expect(result.originalBytes).toBe(originalBytes);
          expect(result.keptBytes).toBe(utf8Bytes(result.text));
          expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
          expect(result.truncated).toBe(result.text !== text);
          expect(result.text).not.toContain("\uFFFD");
          expect(LONE_SURROGATE.test(result.text)).toBe(false);
          const body = result.text.endsWith("\n") ? result.text.slice(0, -1) : result.text;
          if (direction === "head") {
            expect(text.startsWith(body)).toBe(true);
          } else {
            expect(text.endsWith(result.text)).toBe(true);
          }
        }
      }
    }
  });

  it("marks line-capped output as truncated and counts the marker bytes", () => {
    const long = "x".repeat(MAX_LINE_LENGTH + 5);
    const legacy = truncateTail(long);
    const result = truncateWithMetadata(long);
    expect(legacy.truncated).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(MAX_LINE_LENGTH + 5);
    expect(result.keptBytes).toBe(utf8Bytes(capLineLength(long)));
  });

  it("treats Infinity as an unbounded byte budget and floors fractional budgets", () => {
    const text = "x".repeat(MAX_OUTPUT_BYTES + 10).replace(/x{100}/g, "$&\n");
    expect(truncateWithMetadata(text, { maxBytes: Number.POSITIVE_INFINITY }).truncated).toBe(
      false,
    );
    expect(truncateWithMetadata("abc", { direction: "head", maxBytes: 2.9 }).text).toBe("ab");
  });

  it("rejects negative and NaN budgets with an actionable error", () => {
    expect(() => truncateWithMetadata("abc", { maxBytes: -1 })).toThrow(
      /maxBytes must be a non-negative number or Infinity, received -1/,
    );
    expect(() => truncateWithMetadata("abc", { maxLines: Number.NaN })).toThrow(RangeError);
  });
});
