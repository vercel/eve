import { describe, expect, it } from "vitest";

import {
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

describe("truncateUtf8", () => {
  const bytes = (value: string) => Buffer.byteLength(value, "utf8");

  it("returns text within budget unchanged with matching byte counts", () => {
    expect(truncateUtf8("héllo", { maxBytes: 6 })).toEqual({
      text: "héllo",
      truncated: false,
      originalBytes: 6,
      keptBytes: 6,
    });
  });

  it("defaults to MAX_OUTPUT_BYTES from the head", () => {
    const result = truncateUtf8("a".repeat(MAX_OUTPUT_BYTES + 10));
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(MAX_OUTPUT_BYTES + 10);
    expect(result.keptBytes).toBe(MAX_OUTPUT_BYTES);
    expect(result.text).toBe("a".repeat(MAX_OUTPUT_BYTES));
  });

  it("reports an untruncated empty input for any budget", () => {
    for (const maxBytes of [0, 1, MAX_OUTPUT_BYTES]) {
      expect(truncateUtf8("", { maxBytes })).toEqual({
        text: "",
        truncated: false,
        originalBytes: 0,
        keptBytes: 0,
      });
    }
  });

  it("keeps nothing for a zero budget on non-empty input", () => {
    for (const direction of ["head", "tail"] as const) {
      expect(truncateUtf8("abc", { maxBytes: 0, direction })).toEqual({
        text: "",
        truncated: true,
        originalBytes: 3,
        keptBytes: 0,
      });
    }
  });

  it("keeps the last bytes when truncating from the tail", () => {
    expect(truncateUtf8("abcdef", { maxBytes: 2, direction: "tail" })).toEqual({
      text: "ef",
      truncated: true,
      originalBytes: 6,
      keptBytes: 2,
    });
  });

  it("treats an exact-fit budget as untruncated", () => {
    const text = "€€";
    expect(truncateUtf8(text, { maxBytes: bytes(text), direction: "tail" })).toMatchObject({
      text,
      truncated: false,
    });
  });

  it.each([
    ["two-byte", "é", 2],
    ["three-byte", "€", 3],
    ["four-byte", "😀", 4],
  ])("never splits a %s code point from the head", (_label, char, width) => {
    const text = char.repeat(3);
    for (let maxBytes = 0; maxBytes <= width * 3; maxBytes += 1) {
      const result = truncateUtf8(text, { maxBytes });
      const whole = Math.floor(maxBytes / width);
      expect(result.text).toBe(char.repeat(whole));
      expect(result.keptBytes).toBe(whole * width);
      expect(result.keptBytes).toBe(bytes(result.text));
      expect(result.text).not.toContain("\uFFFD");
      expect(result.truncated).toBe(whole < 3);
      expect(result.originalBytes).toBe(width * 3);
    }
  });

  it.each([
    ["two-byte", "é", 2],
    ["three-byte", "€", 3],
    ["four-byte", "😀", 4],
  ])("never splits a %s code point from the tail", (_label, char, width) => {
    const text = `ab${char.repeat(3)}`;
    for (let maxBytes = 0; maxBytes <= width * 3; maxBytes += 1) {
      const result = truncateUtf8(text, { maxBytes, direction: "tail" });
      const whole = Math.floor(maxBytes / width);
      expect(result.text).toBe(char.repeat(whole));
      expect(result.keptBytes).toBe(bytes(result.text));
      expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
    }
  });

  it("drops a whole code point that straddles the budget in mixed text", () => {
    expect(truncateUtf8("a😀b", { maxBytes: 3 })).toEqual({
      text: "a",
      truncated: true,
      originalBytes: 6,
      keptBytes: 1,
    });
    expect(truncateUtf8("a😀b", { maxBytes: 3, direction: "tail" })).toEqual({
      text: "b",
      truncated: true,
      originalBytes: 6,
      keptBytes: 1,
    });
  });

  it("keeps combining sequences as separate code points without corrupting bytes", () => {
    const text = "e\u0301e\u0301";
    const result = truncateUtf8(text, { maxBytes: 4 });
    expect(result.text).toBe("e\u0301e");
    expect(result.keptBytes).toBe(4);
  });

  it("counts lone surrogates as their three-byte replacement encoding", () => {
    const result = truncateUtf8("\uD800x", { maxBytes: 2 });
    expect(result.originalBytes).toBe(4);
    expect(result.text).toBe("");
    expect(result.keptBytes).toBe(0);
  });

  it("does not interpret lines or cap line length", () => {
    const text = `${"x".repeat(MAX_LINE_LENGTH + 5)}\n`;
    expect(truncateUtf8(text).text).toBe(text);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects an invalid maxBytes of %s",
    (maxBytes) => {
      expect(() => truncateUtf8("abc", { maxBytes })).toThrow(RangeError);
      expect(() => truncateUtf8("abc", { maxBytes })).toThrow(/non-negative safe integer/);
    },
  );
});
