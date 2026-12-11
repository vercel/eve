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

describe("truncateUtf8Bytes", () => {
  it("returns text within budget unchanged with matching metadata", () => {
    expect(truncateUtf8Bytes("héllo", 6)).toEqual({
      text: "héllo",
      truncated: false,
      originalBytes: 6,
      keptBytes: 6,
    });
  });

  it("treats a budget equal to the byte length as untruncated", () => {
    expect(truncateUtf8Bytes("€€", 6, "tail")).toEqual({
      text: "€€",
      truncated: false,
      originalBytes: 6,
      keptBytes: 6,
    });
  });

  it("reports empty input as untruncated for any budget", () => {
    for (const direction of ["head", "tail"] as const) {
      expect(truncateUtf8Bytes("", 0, direction)).toEqual({
        text: "",
        truncated: false,
        originalBytes: 0,
        keptBytes: 0,
      });
      expect(truncateUtf8Bytes("", 10, direction).truncated).toBe(false);
    }
  });

  it("keeps nothing for a zero budget and reports the dropped bytes", () => {
    for (const direction of ["head", "tail"] as const) {
      expect(truncateUtf8Bytes("abc", 0, direction)).toEqual({
        text: "",
        truncated: true,
        originalBytes: 3,
        keptBytes: 0,
      });
    }
  });

  it("keeps the leading bytes for head and the trailing bytes for tail", () => {
    expect(truncateUtf8Bytes("abcdef", 4).text).toBe("abcd");
    expect(truncateUtf8Bytes("abcdef", 4, "head").text).toBe("abcd");
    expect(truncateUtf8Bytes("abcdef", 4, "tail").text).toBe("cdef");
  });

  const multiByteCases = [
    { label: "2-byte", char: "é", width: 2 },
    { label: "3-byte", char: "€", width: 3 },
    { label: "4-byte", char: "😀", width: 4 },
  ];

  it.each(multiByteCases)(
    "never splits a $label code point at the head boundary",
    ({ char, width }) => {
      const text = `a${char}b`;
      for (let budget = 1; budget <= width; budget++) {
        expect(truncateUtf8Bytes(text, budget, "head")).toEqual({
          text: "a",
          truncated: true,
          originalBytes: width + 2,
          keptBytes: 1,
        });
      }
      expect(truncateUtf8Bytes(text, width + 1, "head").text).toBe(`a${char}`);
    },
  );

  it.each(multiByteCases)(
    "never splits a $label code point at the tail boundary",
    ({ char, width }) => {
      const text = `a${char}b`;
      for (let budget = 1; budget <= width; budget++) {
        expect(truncateUtf8Bytes(text, budget, "tail")).toEqual({
          text: "b",
          truncated: true,
          originalBytes: width + 2,
          keptBytes: 1,
        });
      }
      expect(truncateUtf8Bytes(text, width + 1, "tail").text).toBe(`${char}b`);
    },
  );

  it("drops a lone multi-byte code point that exceeds the budget", () => {
    expect(truncateUtf8Bytes("😀", 3, "head")).toEqual({
      text: "",
      truncated: true,
      originalBytes: 4,
      keptBytes: 0,
    });
    expect(truncateUtf8Bytes("😀", 3, "tail").text).toBe("");
  });

  it("keeps metadata consistent with the returned text across every budget", () => {
    const text = "aé€😀\nz😀€éa";
    const originalBytes = Buffer.byteLength(text, "utf8");
    for (const direction of ["head", "tail"] as const) {
      for (let budget = 0; budget <= originalBytes + 1; budget++) {
        const result = truncateUtf8Bytes(text, budget, direction);
        expect(result.originalBytes).toBe(originalBytes);
        expect(result.keptBytes).toBe(Buffer.byteLength(result.text, "utf8"));
        expect(result.keptBytes).toBeLessThanOrEqual(budget);
        expect(result.keptBytes).toBeGreaterThan(budget - 4);
        expect(result.truncated).toBe(result.keptBytes < originalBytes);
        expect(result.text).not.toContain("\uFFFD");
        const isEdge =
          direction === "head" ? text.startsWith(result.text) : text.endsWith(result.text);
        expect(isEdge).toBe(true);
      }
    }
  });

  it("floors fractional budgets and accepts an infinite budget", () => {
    expect(truncateUtf8Bytes("abcdef", 2.9).text).toBe("ab");
    expect(truncateUtf8Bytes("abcdef", Number.POSITIVE_INFINITY)).toEqual({
      text: "abcdef",
      truncated: false,
      originalBytes: 6,
      keptBytes: 6,
    });
  });

  it.each([-1, Number.NaN, Number.NEGATIVE_INFINITY])(
    "rejects an invalid budget of %s",
    (budget) => {
      expect(() => truncateUtf8Bytes("abc", budget)).toThrow(RangeError);
    },
  );
});

describe("capLineLength", () => {
  it("returns lines at the limit unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("does not split a surrogate pair at the cut point", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(capped.isWellFormed()).toBe(true);
  });

  it("keeps a surrogate pair that ends exactly at the cut point", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });
});
