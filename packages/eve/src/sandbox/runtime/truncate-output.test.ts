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

function isWellFormedUtf16(text: string): boolean {
  return !LONE_SURROGATE.test(text);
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
  it("returns lines at exactly the max length unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("caps lines one code unit over the max length", () => {
    const line = "x".repeat(MAX_LINE_LENGTH + 1);
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH)} [truncated]`);
  });

  it("never splits a surrogate pair that straddles the boundary", () => {
    const line = `${"a".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"a".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(isWellFormedUtf16(capped)).toBe(true);
    expect(Buffer.from(capped, "utf8").toString("utf8")).toBe(capped);
  });

  it("keeps a surrogate pair that ends exactly at the boundary", () => {
    const line = `${"a".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"a".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });

  it("caps multi-byte BMP text by code units without producing replacement characters", () => {
    const capped = capLineLength("€".repeat(MAX_LINE_LENGTH + 10));
    expect(capped).toBe(`${"€".repeat(MAX_LINE_LENGTH)} [truncated]`);
    expect(capped).not.toContain("\uFFFD");
  });

  it("keeps a worst-case capped line inside the default byte budget", () => {
    const worstCase = capLineLength("€".repeat(MAX_LINE_LENGTH * 2));
    expect(utf8Bytes(worstCase) + 1).toBeLessThan(MAX_OUTPUT_BYTES);
  });
});

describe("truncateWithMetadata", () => {
  const directions = ["head", "tail"] as const;

  it.each(directions)("reports empty input as untruncated (%s)", (direction) => {
    expect(truncateWithMetadata("", { direction })).toEqual({
      text: "",
      metadata: { truncated: false, originalBytes: 0, keptBytes: 0 },
    });
  });

  it.each(directions)("reports empty input as untruncated with zero budgets (%s)", (direction) => {
    expect(truncateWithMetadata("", { direction, maxBytes: 0, maxLines: 0 })).toEqual({
      text: "",
      metadata: { truncated: false, originalBytes: 0, keptBytes: 0 },
    });
  });

  it.each(directions)("keeps nothing with a zero byte budget (%s)", (direction) => {
    const text = "alpha\nbeta\n";
    expect(truncateWithMetadata(text, { direction, maxBytes: 0 })).toEqual({
      text: "",
      metadata: { truncated: true, originalBytes: utf8Bytes(text), keptBytes: 0 },
    });
  });

  it.each(directions)("keeps nothing with a zero line budget (%s)", (direction) => {
    expect(truncateWithMetadata("alpha\nbeta", { direction, maxLines: 0 })).toEqual({
      text: "",
      metadata: { truncated: true, originalBytes: 10, keptBytes: 0 },
    });
  });

  it.each(directions)("does not emit a stray newline when nothing fits (%s)", (direction) => {
    expect(truncateWithMetadata("\n", { direction, maxBytes: 0 })).toEqual({
      text: "",
      metadata: { truncated: true, originalBytes: 1, keptBytes: 0 },
    });
  });

  it.each(["one line", "a\nb\n", "\n", "\n\n", "a\r\nb\r\n", "é€😀\n漢字"])(
    "returns %j byte-for-byte when within budget",
    (text) => {
      for (const direction of directions) {
        const result = truncateWithMetadata(text, { direction });
        expect(result.text).toBe(text);
        expect(result.metadata).toEqual({
          truncated: false,
          originalBytes: utf8Bytes(text),
          keptBytes: utf8Bytes(text),
        });
      }
    },
  );

  it("counts UTF-8 bytes rather than UTF-16 code units", () => {
    const text = "é€😀";
    expect(text.length).toBe(4);
    expect(truncateWithMetadata(text, { direction: "head" }).metadata).toEqual({
      truncated: false,
      originalBytes: 9,
      keptBytes: 9,
    });
  });

  it("keeps a line whose bytes plus newline exactly fill the budget", () => {
    const result = truncateWithMetadata("€€€\n€€€\n", { direction: "head", maxBytes: 10 });
    expect(result.text).toBe("€€€");
    expect(result.metadata).toEqual({ truncated: true, originalBytes: 20, keptBytes: 9 });
  });

  it("drops a multi-byte line one byte over the budget instead of splitting it", () => {
    const result = truncateWithMetadata("€€€\n€€€\n", { direction: "tail", maxBytes: 9 });
    expect(result.text).toBe("");
    expect(result.metadata).toEqual({ truncated: true, originalBytes: 20, keptBytes: 0 });
  });

  it.each(directions)(
    "never splits multi-byte characters when the budget falls mid-character (%s)",
    (direction) => {
      const lines = Array.from({ length: 50 }, (_, i) => `${i}:${"😀€é".repeat(i % 7)}`);
      const text = lines.join("\n");
      for (let maxBytes = 0; maxBytes <= 120; maxBytes++) {
        const result = truncateWithMetadata(text, { direction, maxBytes });
        expect(result.metadata.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.metadata.keptBytes).toBe(utf8Bytes(result.text));
        expect(isWellFormedUtf16(result.text)).toBe(true);
        expect(result.text).not.toContain("\uFFFD");
        const keptLines = result.text === "" ? [] : result.text.split("\n");
        const expected =
          direction === "head"
            ? lines.slice(0, keptLines.length)
            : lines.slice(lines.length - keptLines.length);
        expect(keptLines).toEqual(expected);
      }
    },
  );

  it("keeps the first or last lines under a line budget", () => {
    const text = "1\n2\n3\n4\n";
    expect(truncateWithMetadata(text, { direction: "head", maxLines: 2 })).toEqual({
      text: "1\n2",
      metadata: { truncated: true, originalBytes: 8, keptBytes: 3 },
    });
    expect(truncateWithMetadata(text, { direction: "tail", maxLines: 2 })).toEqual({
      text: "3\n4\n",
      metadata: { truncated: true, originalBytes: 8, keptBytes: 4 },
    });
  });

  it("reports line capping as truncation even when every line is kept", () => {
    const text = `short\n${"x".repeat(MAX_LINE_LENGTH + 500)}`;
    const result = truncateWithMetadata(text, { direction: "head" });
    expect(result.text).toBe(`short\n${"x".repeat(MAX_LINE_LENGTH)} [truncated]`);
    expect(result.metadata).toEqual({
      truncated: true,
      originalBytes: utf8Bytes(text),
      keptBytes: utf8Bytes(result.text),
    });
  });

  it("matches truncateHead and truncateTail with default budgets", () => {
    const text = Array.from({ length: 300 }, (_, i) => `${i}: ${"ü".repeat(200)}`).join("\n");
    const head = truncateWithMetadata(text, { direction: "head" });
    const tail = truncateWithMetadata(text, { direction: "tail" });
    expect(head.text).toBe(truncateHead(text).output);
    expect(tail.text).toBe(truncateTail(text).output);
    expect(head.metadata.truncated).toBe(true);
    expect(tail.metadata.truncated).toBe(true);
    expect(head.metadata.originalBytes).toBe(utf8Bytes(text));
    expect(head.metadata.keptBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(tail.metadata.keptBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid budget of %s",
    (budget) => {
      expect(() => truncateWithMetadata("x", { direction: "head", maxBytes: budget })).toThrow(
        RangeError,
      );
      expect(() => truncateWithMetadata("x", { direction: "tail", maxLines: budget })).toThrow(
        /maxLines must be a non-negative safe integer/,
      );
    },
  );
});
