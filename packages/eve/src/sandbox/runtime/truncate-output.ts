import { utf8ByteLength } from "#shared/bytes.js";

export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

export interface TruncationMetadata {
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

export interface TruncatedText extends TruncationMetadata {
  readonly text: string;
}

interface TruncationResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly lineTruncated: boolean;
  readonly totalLines: number;
  readonly outputLines: number;
}

export function truncateHead(text: string): TruncationResult {
  return truncateByDirection(text, "head");
}

export function truncateTail(text: string): TruncationResult {
  return truncateByDirection(text, "tail");
}

function truncateByDirection(text: string, direction: "head" | "tail"): TruncationResult {
  if (text.length === 0) {
    return {
      output: "",
      outputLines: 0,
      totalLines: 0,
      truncated: false,
      lineTruncated: false,
    };
  }
  const rawLines = text.split("\n");
  const hasTrailingNewline = rawLines[rawLines.length - 1] === "";
  const logicalLines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
  const totalLines = logicalLines.length;
  const fromStart = direction === "head";

  const kept: string[] = [];
  let bytes = 0;
  let lineTruncated = false;

  const start = fromStart ? 0 : logicalLines.length - 1;
  const step = fromStart ? 1 : -1;

  for (
    let i = start;
    i >= 0 && i < logicalLines.length && kept.length < MAX_OUTPUT_LINES;
    i += step
  ) {
    const rawLine = logicalLines[i] ?? "";
    if (rawLine.length > MAX_LINE_LENGTH) {
      lineTruncated = true;
    }
    const line = capLineLength(rawLine);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;

    if (bytes + lineBytes > MAX_OUTPUT_BYTES && kept.length > 0) {
      break;
    }

    kept.push(line);
    bytes += lineBytes;
  }

  if (!fromStart) {
    kept.reverse();
  }

  const truncated = kept.length < totalLines;
  const preserveTrailingNewline = hasTrailingNewline && (!fromStart || !truncated);
  const output = kept.join("\n") + (preserveTrailingNewline ? "\n" : "");

  return {
    output,
    outputLines: kept.length,
    totalLines,
    truncated,
    lineTruncated,
  };
}

export function capLineLength(line: string): string {
  if (line.length <= MAX_LINE_LENGTH) {
    return line;
  }
  const end = isHighSurrogate(line.charCodeAt(MAX_LINE_LENGTH - 1))
    ? MAX_LINE_LENGTH - 1
    : MAX_LINE_LENGTH;
  return line.slice(0, end) + LINE_TRUNCATION_SUFFIX;
}

export function truncateUtf8(
  text: string,
  maxBytes: number,
  direction: "head" | "tail" = "head",
): TruncatedText {
  if (Number.isNaN(maxBytes)) {
    throw new RangeError("truncateUtf8 maxBytes must be a number of bytes, received NaN.");
  }
  const budget = Math.max(0, Math.floor(maxBytes));
  const originalBytes = utf8ByteLength(text);
  if (originalBytes <= budget) {
    return { text, truncated: false, originalBytes, keptBytes: originalBytes };
  }
  const kept = direction === "head" ? keepUtf8Head(text, budget) : keepUtf8Tail(text, budget);
  return { ...kept, truncated: true, originalBytes };
}

function keepUtf8Head(text: string, budget: number): { text: string; keptBytes: number } {
  let end = 0;
  let keptBytes = 0;
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    const width = utf8Width(codePoint);
    if (keptBytes + width > budget) break;
    keptBytes += width;
    end += codePoint > 0xffff ? 2 : 1;
  }
  return { text: text.slice(0, end), keptBytes };
}

function keepUtf8Tail(text: string, budget: number): { text: string; keptBytes: number } {
  let start = text.length;
  let keptBytes = 0;
  while (start > 0) {
    const units =
      start > 1 &&
      isLowSurrogate(text.charCodeAt(start - 1)) &&
      isHighSurrogate(text.charCodeAt(start - 2))
        ? 2
        : 1;
    const width = utf8Width(text.codePointAt(start - units)!);
    if (keptBytes + width > budget) break;
    keptBytes += width;
    start -= units;
  }
  return { text: text.slice(start), keptBytes };
}

function utf8Width(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint > 0xffff ? 4 : 3;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}
