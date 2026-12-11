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

function isWellFormedUtf8(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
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
  it("never splits a surrogate pair at the length boundary", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}😀tail`;
    const capped = capLineLength(line);
    expect(isWellFormedUtf8(capped)).toBe(true);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
  });

  it("keeps a surrogate pair that ends exactly at the boundary", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}😀tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}😀 [truncated]`);
  });
});

describe("truncateOutput", () => {
  it.each(["head", "tail"] as const)(
    "matches %s truncation output with default limits and reports byte counts",
    (direction) => {
      const lines = Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `línea ${i} €`);
      const text = `${lines.join("\n")}\n`;
      const legacy = direction === "head" ? truncateHead(text) : truncateTail(text);
      expect(truncateOutput(text, { direction })).toEqual({
        text: legacy.output,
        truncated: true,
        originalBytes: Buffer.byteLength(text, "utf8"),
        keptBytes: Buffer.byteLength(legacy.output, "utf8"),
      });
    },
  );

  it.each([
    ["empty input", "", {}],
    ["empty input with a zero byte budget", "", { maxBytes: 0 }],
    ["empty input with a zero line budget", "", { maxLines: 0 }],
  ])("reports %s as untruncated", (_name, text, limits) => {
    expect(truncateOutput(text, { direction: "tail", ...limits })).toEqual({
      text: "",
      truncated: false,
      originalBytes: 0,
      keptBytes: 0,
    });
  });

  it.each([
    ["head", { maxBytes: 0 }],
    ["tail", { maxBytes: 0 }],
    ["head", { maxLines: 0 }],
    ["tail", { maxLines: 0 }],
  ] as const)("keeps nothing for %s with %o", (direction, limits) => {
    expect(truncateOutput("é\n😀\n", { direction, ...limits })).toEqual({
      text: "",
      truncated: true,
      originalBytes: 8,
      keptBytes: 0,
    });
  });

  it("reports untouched text as untruncated with equal byte counts", () => {
    expect(truncateOutput("naïve 😀\n", { direction: "head" })).toEqual({
      text: "naïve 😀\n",
      truncated: false,
      originalBytes: 12,
      keptBytes: 12,
    });
  });

  it("reports a capped long line as truncated even when every line is kept", () => {
    const result = truncateOutput("x".repeat(MAX_LINE_LENGTH + 1), { direction: "head" });
    expect(result).toMatchObject({
      truncated: true,
      originalBytes: MAX_LINE_LENGTH + 1,
      keptBytes: MAX_LINE_LENGTH + " [truncated]".length,
    });
  });

  it("drops whole lines that do not fit the byte budget", () => {
    const text = "αβ\nγδ\n";
    expect(truncateOutput(text, { direction: "head", maxBytes: 9 })).toEqual({
      text: "αβ",
      truncated: true,
      originalBytes: 10,
      keptBytes: 4,
    });
    expect(truncateOutput(text, { direction: "tail", maxBytes: 9 })).toEqual({
      text: "γδ\n",
      truncated: true,
      originalBytes: 10,
      keptBytes: 5,
    });
    expect(truncateOutput(text, { direction: "tail", maxBytes: 10 }).truncated).toBe(false);
  });

  it.each([
    ["head", 1, "a"],
    ["head", 4, "a"],
    ["head", 5, "a😀"],
    ["head", 7, "a😀é"],
    ["tail", 2, ""],
    ["tail", 3, "€"],
    ["tail", 4, "€"],
    ["tail", 5, "é€"],
    ["tail", 8, "é€"],
    ["tail", 9, "😀é€"],
  ] as const)(
    "cuts an oversized %s line at a code point boundary within %i bytes",
    (direction, maxBytes, expected) => {
      const result = truncateOutput("a😀é€", { direction, maxBytes });
      expect(result).toEqual({
        text: expected,
        truncated: true,
        originalBytes: 10,
        keptBytes: Buffer.byteLength(expected, "utf8"),
      });
    },
  );

  it("keeps the trailing newline when tail-cutting an oversized final line", () => {
    expect(truncateOutput("😀😀\n", { direction: "tail", maxBytes: 5 }).text).toBe("😀\n");
    expect(truncateOutput("😀😀\n", { direction: "tail", maxBytes: 1 }).text).toBe("\n");
  });

  it.each(["head", "tail"] as const)(
    "stays well-formed and within every byte budget for %s",
    (direction) => {
      const text = "aé€😀\n😀€éa\n𝄞x\n";
      const originalBytes = Buffer.byteLength(text, "utf8");
      for (let maxBytes = 0; maxBytes <= originalBytes; maxBytes += 1) {
        const result = truncateOutput(text, { direction, maxBytes });
        expect(isWellFormedUtf8(result.text)).toBe(true);
        expect(result.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(result.keptBytes).toBe(Buffer.byteLength(result.text, "utf8"));
        expect(result.truncated).toBe(maxBytes < originalBytes);
        expect(
          direction === "head" ? text.startsWith(result.text) : text.endsWith(result.text),
        ).toBe(true);
      }
    },
  );

  it("limits kept lines independently of the byte budget", () => {
    expect(truncateOutput("1\n2\n3\n", { direction: "tail", maxLines: 2 })).toEqual({
      text: "2\n3\n",
      truncated: true,
      originalBytes: 6,
      keptBytes: 4,
    });
  });

  it.each([
    ["maxBytes", -1],
    ["maxBytes", 1.5],
    ["maxBytes", Number.NaN],
    ["maxLines", Number.POSITIVE_INFINITY],
    ["maxLines", -1],
  ] as const)("rejects %s of %d with an actionable error", (name, value) => {
    expect(() => truncateOutput("text", { direction: "head", [name]: value })).toThrow(
      new RangeError(
        `truncateOutput ${name} must be a non-negative safe integer; received ${String(value)}.`,
      ),
    );
  });
});
