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

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;

function utf8(value: string): number {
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
  it("returns lines at exactly the max length unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("caps lines one code unit over the max length", () => {
    const capped = capLineLength("x".repeat(MAX_LINE_LENGTH + 1));
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH)} [truncated]`);
  });

  it("never splits a surrogate pair at the cap boundary", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(LONE_SURROGATE.test(capped)).toBe(false);
    expect(Buffer.from(capped, "utf8").toString("utf8")).toBe(capped);
  });

  it("keeps a surrogate pair that ends exactly at the cap boundary", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });

  it("keeps whole 3-byte BMP characters at the cap boundary", () => {
    const line = "€".repeat(MAX_LINE_LENGTH + 1);
    const capped = capLineLength(line);
    expect(capped).toBe(`${"€".repeat(MAX_LINE_LENGTH)} [truncated]`);
    expect(LONE_SURROGATE.test(capped)).toBe(false);
  });
});

describe("truncateOutput", () => {
  it("reports zero bytes and no truncation for empty input", () => {
    expect(truncateOutput("")).toEqual({
      output: "",
      truncated: false,
      originalBytes: 0,
      keptBytes: 0,
    });
  });

  it.each([
    { maxBytes: 0, maxLines: MAX_OUTPUT_LINES },
    { maxBytes: MAX_OUTPUT_BYTES, maxLines: 0 },
    { maxBytes: 0, maxLines: 0 },
  ])("treats empty input as untruncated with budget %j", (budget) => {
    expect(truncateOutput("", budget)).toEqual({
      output: "",
      truncated: false,
      originalBytes: 0,
      keptBytes: 0,
    });
  });

  it.each(["head", "tail"] as const)(
    "drops everything with a zero byte budget (%s)",
    (direction) => {
      const result = truncateOutput("a\nb\n", { direction, maxBytes: 0 });
      expect(result).toEqual({ output: "", truncated: true, originalBytes: 4, keptBytes: 0 });
    },
  );

  it.each(["head", "tail"] as const)(
    "drops everything with a zero line budget (%s)",
    (direction) => {
      const result = truncateOutput("a\nb", { direction, maxLines: 0 });
      expect(result).toEqual({ output: "", truncated: true, originalBytes: 3, keptBytes: 0 });
    },
  );

  it("returns unchanged output with matching byte counts when within budget", () => {
    const text = "héllo\nwörld 😀\n";
    const result = truncateOutput(text);
    expect(result).toEqual({
      output: text,
      truncated: false,
      originalBytes: utf8(text),
      keptBytes: utf8(text),
    });
  });

  it("counts UTF-8 bytes rather than UTF-16 code units", () => {
    const result = truncateOutput("😀€é");
    expect(result.originalBytes).toBe(4 + 3 + 2);
    expect(result.keptBytes).toBe(9);
  });

  it("defaults to tail truncation like truncateTail", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `line ${i}`).join("\n");
    const result = truncateOutput(text);
    expect(result.output).toBe(truncateTail(text).output);
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(utf8(text));
    expect(result.keptBytes).toBe(utf8(result.output));
    expect(result.keptBytes).toBeLessThan(result.originalBytes);
  });

  it("matches truncateHead output for head direction", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `line ${i}`).join("\n");
    expect(truncateOutput(text, { direction: "head" }).output).toBe(truncateHead(text).output);
  });

  it("reports line capping as truncation even when no line is dropped", () => {
    const text = "x".repeat(MAX_LINE_LENGTH + 1);
    const legacy = truncateTail(text);
    expect(legacy.truncated).toBe(false);
    expect(legacy.lineTruncated).toBe(true);
    const result = truncateOutput(text);
    expect(result.truncated).toBe(true);
    expect(result.originalBytes).toBe(MAX_LINE_LENGTH + 1);
    expect(result.keptBytes).toBe(utf8(result.output));
  });

  it("keeps only whole multi-byte lines when the byte budget falls mid-character", () => {
    const text = "😀😀\n€€€\nok";
    const result = truncateOutput(text, { direction: "head", maxBytes: 10 });
    expect(result.output).toBe("😀😀");
    expect(result.truncated).toBe(true);
    expect(result.keptBytes).toBe(8);
    expect(result.originalBytes).toBe(8 + 1 + 9 + 1 + 2);
  });

  it("drops a multi-byte line that would overflow the budget by its newline", () => {
    const result = truncateOutput("€€\n", { maxBytes: 6 });
    expect(result).toEqual({ output: "", truncated: true, originalBytes: 7, keptBytes: 0 });
    expect(truncateOutput("€€\n", { maxBytes: 7 }).output).toBe("€€\n");
  });

  it("budgets a newline for every kept line, including an unterminated last line", () => {
    const text = "first\n😀\n€";
    expect(truncateOutput(text, { maxBytes: 8 }).output).toBe("€");
    const result = truncateOutput(text, { direction: "tail", maxBytes: 10 });
    expect(result.output).toBe("😀\n€");
    expect(result.keptBytes).toBe(8);
    expect(result.truncated).toBe(true);
  });

  it.each(["head", "tail"] as const)(
    "keeps kept output within the byte budget and free of lone surrogates (%s)",
    (direction) => {
      const text = Array.from({ length: 50 }, (_, i) => `${i}${"😀€é".repeat(i)}`).join("\n");
      for (const maxBytes of [1, 3, 4, 17, 64, 255, 1024]) {
        const result = truncateOutput(text, { direction, maxBytes });
        expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.keptBytes).toBe(utf8(result.output));
        expect(LONE_SURROGATE.test(result.output)).toBe(false);
        expect(result.truncated).toBe(result.keptBytes < result.originalBytes);
      }
    },
  );

  it("respects a custom line budget", () => {
    const result = truncateOutput("a\nb\nc\nd\n", { maxLines: 2 });
    expect(result.output).toBe("c\nd\n");
    expect(result.truncated).toBe(true);
    expect(truncateOutput("a\nb\nc\nd\n", { direction: "head", maxLines: 2 }).output).toBe("a\nb");
  });

  it("preserves a lone newline", () => {
    expect(truncateOutput("\n")).toEqual({
      output: "\n",
      truncated: false,
      originalBytes: 1,
      keptBytes: 1,
    });
  });

  it("fits the widest capped line under the default byte budget", () => {
    const text = "€".repeat(MAX_LINE_LENGTH * 2);
    const result = truncateOutput(text);
    expect(result.output).toBe(capLineLength(text));
    expect(result.keptBytes).toBeLessThan(MAX_OUTPUT_BYTES);
  });

  it.each([
    { maxBytes: -1 },
    { maxLines: -1 },
    { maxBytes: 1.5 },
    { maxLines: Number.NaN },
    { maxBytes: Number.POSITIVE_INFINITY },
  ])("rejects invalid budget %j", (budget) => {
    expect(() => truncateOutput("text", budget)).toThrow(RangeError);
  });
});
