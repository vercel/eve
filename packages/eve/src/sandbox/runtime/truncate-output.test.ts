import { describe, expect, it } from "vitest";

import {
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateHead,
  truncateTail,
  truncateWithMetadata,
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

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

describe("truncateWithMetadata", () => {
  it("reports untruncated metadata for small text and defaults to keeping the tail", () => {
    const text = "line 1\nline 2\n";
    expect(truncateWithMetadata(text)).toEqual({
      keptBytes: utf8Bytes(text),
      originalBytes: utf8Bytes(text),
      text,
      truncated: false,
    });
  });

  it("matches truncateTail and truncateHead output under the default budget", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `line ${i}`).join("\n");
    const tail = truncateWithMetadata(text);
    const head = truncateWithMetadata(text, { direction: "head" });
    expect(tail.text).toBe(truncateTail(text).output);
    expect(head.text).toBe(truncateHead(text).output);
    expect(tail).toMatchObject({ originalBytes: utf8Bytes(text), truncated: true });
    expect(tail.keptBytes).toBe(utf8Bytes(tail.text));
    expect(head.keptBytes).toBe(utf8Bytes(head.text));
  });

  it.each(["head", "tail"] as const)("reports empty input as untruncated (%s)", (direction) => {
    expect(truncateWithMetadata("", { direction })).toEqual({
      keptBytes: 0,
      originalBytes: 0,
      text: "",
      truncated: false,
    });
    expect(truncateWithMetadata("", { direction, maxBytes: 0 }).truncated).toBe(false);
  });

  it.each(["head", "tail"] as const)("keeps nothing under a zero budget (%s)", (direction) => {
    expect(truncateWithMetadata("abc", { direction, maxBytes: 0 })).toEqual({
      keptBytes: 0,
      originalBytes: 3,
      text: "",
      truncated: true,
    });
  });

  it("treats a budget equal to the byte length as untruncated", () => {
    const text = "héllo";
    expect(truncateWithMetadata(text, { maxBytes: utf8Bytes(text) })).toMatchObject({
      text,
      truncated: false,
    });
    expect(truncateWithMetadata(text, { maxBytes: Number.POSITIVE_INFINITY }).text).toBe(text);
  });

  it.each([
    ["two-byte", "é", 2],
    ["three-byte", "€", 3],
    ["four-byte surrogate pair", "😀", 4],
  ])("never splits a %s character at the head boundary", (_name, char, width) => {
    const text = `ab${char}cd`;
    for (let budget = 0; budget <= utf8Bytes(text); budget++) {
      const result = truncateWithMetadata(text, { direction: "head", maxBytes: budget });
      expect(result.text).not.toContain("\uFFFD");
      expect(text.startsWith(result.text)).toBe(true);
      expect(result.keptBytes).toBe(utf8Bytes(result.text));
      expect(result.keptBytes).toBeLessThanOrEqual(budget);
      expect(result.truncated).toBe(budget < utf8Bytes(text));
    }
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 2 + width - 1 }).text).toBe(
      "ab",
    );
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 2 + width }).text).toBe(
      `ab${char}`,
    );
  });

  it.each([
    ["two-byte", "é", 2],
    ["three-byte", "€", 3],
    ["four-byte surrogate pair", "😀", 4],
  ])("never splits a %s character at the tail boundary", (_name, char, width) => {
    const text = `ab${char}cd`;
    for (let budget = 0; budget <= utf8Bytes(text); budget++) {
      const result = truncateWithMetadata(text, { direction: "tail", maxBytes: budget });
      expect(result.text).not.toContain("\uFFFD");
      expect(text.endsWith(result.text)).toBe(true);
      expect(result.keptBytes).toBe(utf8Bytes(result.text));
      expect(result.keptBytes).toBeLessThanOrEqual(budget);
    }
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 2 + width - 1 }).text).toBe(
      "cd",
    );
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 2 + width }).text).toBe(
      `${char}cd`,
    );
  });

  it("keeps whole characters from text made only of multi-byte characters", () => {
    const text = "日本語テキスト";
    const result = truncateWithMetadata(text, { direction: "head", maxBytes: 8 });
    expect(result).toEqual({
      keptBytes: 6,
      originalBytes: 21,
      text: "日本",
      truncated: true,
    });
  });

  it("floors fractional budgets", () => {
    expect(truncateWithMetadata("abcdef", { direction: "head", maxBytes: 2.9 }).text).toBe("ab");
  });

  it.each([-1, Number.NaN, Number.NEGATIVE_INFINITY])(
    "rejects an invalid budget of %s",
    (maxBytes) => {
      expect(() => truncateWithMetadata("abc", { maxBytes })).toThrow(RangeError);
    },
  );

  it("reports a capped long line as truncated even when every line is kept", () => {
    const text = "x".repeat(MAX_LINE_LENGTH + 100);
    const result = truncateWithMetadata(text);
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(MAX_LINE_LENGTH + 100);
    expect(result.keptBytes).toBe(utf8Bytes(result.text));
    expect(result.text).toContain("[truncated]");
  });

  it("applies the byte budget after line selection", () => {
    const text = "first\nsecond\nthird\n";
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 6 }).text).toBe("third\n");
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 7 }).text).toBe("\nthird\n");
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 8 }).text).toBe("first\nse");
  });
});

describe("truncateHead and truncateTail with multi-byte lines", () => {
  it("measures the byte budget in UTF-8 bytes, not UTF-16 code units", () => {
    const line = "€".repeat(500);
    const lines = Array.from({ length: 100 }, () => line);
    const head = truncateHead(lines.join("\n"));
    const tail = truncateTail(lines.join("\n"));
    expect(head.truncated).toBe(true);
    expect(tail.truncated).toBe(true);
    expect(utf8Bytes(head.output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(utf8Bytes(tail.output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(head.outputLines).toBe(Math.floor(MAX_OUTPUT_BYTES / (utf8Bytes(line) + 1)));
  });

  it("caps long lines by code units without splitting a surrogate pair", () => {
    const text = `${"a".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const result = truncateHead(text);
    expect(result.lineTruncated).toBe(true);
    expect(result.output).toBe(`${"a".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(Buffer.from(result.output, "utf8").toString("utf8")).not.toContain("\uFFFD");
  });

  it("keeps a surrogate pair that ends exactly at the line cap", () => {
    const text = `${"a".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(truncateHead(text).output).toBe(`${"a".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });
});
