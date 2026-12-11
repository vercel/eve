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

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function isWellFormedUtf16(text: string): boolean {
  return Buffer.from(text, "utf8").toString("utf8") === text;
}

function exactBudgetText(): string {
  const lines = Array.from({ length: 50 }, () => "x".repeat(1023));
  lines[49] = "x".repeat(1024);
  return lines.join("\n");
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

describe("byte budget boundaries", () => {
  it("keeps text that fills MAX_OUTPUT_BYTES exactly without a trailing newline", () => {
    const text = exactBudgetText();
    expect(byteLength(text)).toBe(MAX_OUTPUT_BYTES);
    expect(truncateTail(text)).toMatchObject({ output: text, truncated: false });
    expect(truncateHead(text)).toMatchObject({ output: text, truncated: false });
  });

  it("truncates text one byte over MAX_OUTPUT_BYTES", () => {
    const text = `${exactBudgetText()}x`;
    const tail = truncateTail(text);
    const head = truncateHead(text);
    expect(tail.truncated).toBe(true);
    expect(head.truncated).toBe(true);
    expect(byteLength(tail.output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(byteLength(head.output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it("counts the trailing newline against the budget", () => {
    const text = `${exactBudgetText()}\n`;
    expect(truncateTail(text).truncated).toBe(true);
    expect(byteLength(truncateTail(text).output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(truncateHead(text).truncated).toBe(true);
    expect(byteLength(truncateHead(text).output)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });
});

describe("capLineLength", () => {
  it("returns lines at exactly MAX_LINE_LENGTH unchanged", () => {
    const line = "x".repeat(MAX_LINE_LENGTH);
    expect(capLineLength(line)).toBe(line);
  });

  it("never splits a surrogate pair at the cap", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 1)}\u{1F600}tail`;
    const capped = capLineLength(line);
    expect(capped).toBe(`${"x".repeat(MAX_LINE_LENGTH - 1)} [truncated]`);
    expect(isWellFormedUtf16(capped)).toBe(true);
  });

  it("keeps a surrogate pair that ends exactly at the cap", () => {
    const line = `${"x".repeat(MAX_LINE_LENGTH - 2)}\u{1F600}tail`;
    expect(capLineLength(line)).toBe(`${"x".repeat(MAX_LINE_LENGTH - 2)}\u{1F600} [truncated]`);
  });

  it("caps multi-byte BMP characters by UTF-16 length", () => {
    const capped = capLineLength("\u00e9".repeat(MAX_LINE_LENGTH + 1));
    expect(capped).toBe(`${"\u00e9".repeat(MAX_LINE_LENGTH)} [truncated]`);
  });
});

describe("truncateWithMetadata", () => {
  it("reports empty input as untruncated", () => {
    expect(truncateWithMetadata("")).toEqual({
      output: "",
      metadata: { truncated: false, originalBytes: 0, keptBytes: 0 },
    });
  });

  it("reports empty input under a zero budget as untruncated", () => {
    expect(truncateWithMetadata("", { maxBytes: 0 })).toEqual({
      output: "",
      metadata: { truncated: false, originalBytes: 0, keptBytes: 0 },
    });
  });

  it.each(["head", "tail"] as const)("drops everything under a zero budget (%s)", (direction) => {
    expect(truncateWithMetadata("abc", { direction, maxBytes: 0 })).toEqual({
      output: "",
      metadata: { truncated: true, originalBytes: 3, keptBytes: 0 },
    });
    expect(truncateWithMetadata("\n", { direction, maxBytes: 0 })).toEqual({
      output: "",
      metadata: { truncated: true, originalBytes: 1, keptBytes: 0 },
    });
  });

  it("defaults to tail truncation with MAX_OUTPUT_BYTES", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i}: ${"x".repeat(490)}`);
    const text = lines.join("\n");
    const result = truncateWithMetadata(text);
    expect(result.output).toBe(truncateTail(text).output);
    expect(result.output.endsWith("199: " + "x".repeat(490))).toBe(true);
    expect(result.metadata).toEqual({
      truncated: true,
      originalBytes: byteLength(text),
      keptBytes: byteLength(result.output),
    });
    expect(result.metadata.keptBytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  it("matches truncateHead and truncateTail output under the default budget", () => {
    const inputs = [
      "line 1\nline 2\n",
      Array.from({ length: MAX_OUTPUT_LINES + 10 }, (_, i) => `line ${i}`).join("\n"),
      `short\n${"x".repeat(MAX_LINE_LENGTH + 5)}`,
      exactBudgetText(),
      `${exactBudgetText()}\n`,
    ];
    for (const text of inputs) {
      expect(truncateWithMetadata(text, { direction: "head" }).output).toBe(
        truncateHead(text).output,
      );
      expect(truncateWithMetadata(text, { direction: "tail" }).output).toBe(
        truncateTail(text).output,
      );
    }
  });

  it("returns small input unchanged with matching byte counts", () => {
    const text = "hello\nw\u00f6rld \u{1F600}\n";
    expect(truncateWithMetadata(text)).toEqual({
      output: text,
      metadata: { truncated: false, originalBytes: 18, keptBytes: 18 },
    });
  });

  it.each(["head", "tail"] as const)(
    "keeps input that fits the budget exactly (%s)",
    (direction) => {
      expect(truncateWithMetadata("a\nb", { direction, maxBytes: 3 }).metadata).toEqual({
        truncated: false,
        originalBytes: 3,
        keptBytes: 3,
      });
      expect(truncateWithMetadata("a\nb\n", { direction, maxBytes: 4 }).metadata).toEqual({
        truncated: false,
        originalBytes: 4,
        keptBytes: 4,
      });
    },
  );

  it("drops the trailing newline with the last line when head truncation needs its byte", () => {
    expect(truncateWithMetadata("a\nb\n", { direction: "head", maxBytes: 3 })).toEqual({
      output: "a",
      metadata: { truncated: true, originalBytes: 4, keptBytes: 1 },
    });
  });

  it("preserves the trailing newline under tail truncation", () => {
    expect(truncateWithMetadata("a\nb\n", { direction: "tail", maxBytes: 3 })).toEqual({
      output: "b\n",
      metadata: { truncated: true, originalBytes: 4, keptBytes: 2 },
    });
  });

  it("drops whole multi-byte lines before clipping", () => {
    const text = "\u03b1\u03b2\n\u03b3\u03b4\n\u03b5\u03b6";
    expect(byteLength(text)).toBe(14);
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 9 })).toEqual({
      output: "\u03b3\u03b4\n\u03b5\u03b6",
      metadata: { truncated: true, originalBytes: 14, keptBytes: 9 },
    });
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 9 })).toEqual({
      output: "\u03b1\u03b2\n\u03b3\u03b4",
      metadata: { truncated: true, originalBytes: 14, keptBytes: 9 },
    });
  });

  it("clips a single oversized line on three-byte character boundaries", () => {
    const text = "\u20ac\u20ac\u20ac";
    for (const maxBytes of [6, 7, 8]) {
      expect(truncateWithMetadata(text, { direction: "head", maxBytes })).toEqual({
        output: "\u20ac\u20ac",
        metadata: { truncated: true, originalBytes: 9, keptBytes: 6 },
      });
    }
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 2 })).toEqual({
      output: "",
      metadata: { truncated: true, originalBytes: 9, keptBytes: 0 },
    });
  });

  it("clips around four-byte characters without leaving lone surrogates", () => {
    const text = "a\u{1F600}b";
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 4 }).output).toBe("a");
    expect(truncateWithMetadata(text, { direction: "head", maxBytes: 5 }).output).toBe(
      "a\u{1F600}",
    );
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 4 }).output).toBe("b");
    expect(truncateWithMetadata(text, { direction: "tail", maxBytes: 5 }).output).toBe(
      "\u{1F600}b",
    );
  });

  it.each(["head", "tail"] as const)(
    "stays within every budget on mixed-width UTF-8 (%s)",
    (direction) => {
      const text =
        "a\u00e9\u20ac\u{1F600}\nz\u{1F680}\u00df\n\u4e2d\u6587x\n\u{1F469}\u200d\u{1F4BB}";
      const originalBytes = byteLength(text);
      for (let maxBytes = 0; maxBytes <= originalBytes + 2; maxBytes++) {
        const { output, metadata } = truncateWithMetadata(text, { direction, maxBytes });
        expect(metadata.originalBytes).toBe(originalBytes);
        expect(metadata.keptBytes).toBe(byteLength(output));
        expect(metadata.keptBytes).toBeLessThanOrEqual(maxBytes);
        expect(metadata.truncated).toBe(output !== text);
        expect(metadata.truncated).toBe(maxBytes < originalBytes);
        expect(isWellFormedUtf16(output)).toBe(true);
        expect(direction === "head" ? text.startsWith(output) : text.endsWith(output)).toBe(true);
      }
    },
  );

  it("reports line capping as truncation and counts the marker in keptBytes", () => {
    const text = "x".repeat(MAX_LINE_LENGTH + 1);
    const result = truncateWithMetadata(text);
    expect(result.output).toBe(capLineLength(text));
    expect(result.metadata).toEqual({
      truncated: true,
      originalBytes: MAX_LINE_LENGTH + 1,
      keptBytes: byteLength(capLineLength(text)),
    });
  });

  it("still applies the line-count cap under a large byte budget", () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 1 }, () => "x").join("\n");
    const result = truncateWithMetadata(text, { maxBytes: 10 * MAX_OUTPUT_BYTES });
    expect(result.metadata.truncated).toBe(true);
    expect(result.output.split("\n")).toHaveLength(MAX_OUTPUT_LINES);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects an invalid byte budget of %s",
    (maxBytes) => {
      expect(() => truncateWithMetadata("abc", { maxBytes })).toThrow(
        new RangeError(
          `truncateWithMetadata maxBytes must be a non-negative integer, received ${String(maxBytes)}.`,
        ),
      );
    },
  );
});
