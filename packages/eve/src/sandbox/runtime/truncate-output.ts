export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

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

export interface ByteTruncationResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
  direction: "head" | "tail" = "head",
): ByteTruncationResult {
  if (!(maxBytes >= 0)) {
    throw new RangeError(`maxBytes must be a non-negative number, received ${String(maxBytes)}`);
  }
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) {
    return { keptBytes: originalBytes, originalBytes, text, truncated: false };
  }
  const budget = Math.floor(maxBytes);
  const cut = direction === "head" ? utf8HeadCut(text, budget) : utf8TailCut(text, budget);
  return { keptBytes: cut.bytes, originalBytes, text: cut.text, truncated: true };
}

function utf8HeadCut(
  text: string,
  budget: number,
): { readonly text: string; readonly bytes: number } {
  let index = 0;
  let bytes = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const width = utf8Width(codePoint);
    if (bytes + width > budget) break;
    bytes += width;
    index += codePoint > 0xffff ? 2 : 1;
  }
  return { bytes, text: text.slice(0, index) };
}

function utf8TailCut(
  text: string,
  budget: number,
): { readonly text: string; readonly bytes: number } {
  let index = text.length;
  let bytes = 0;
  while (index > 0) {
    const start =
      index >= 2 &&
      isLowSurrogate(text.charCodeAt(index - 1)) &&
      isHighSurrogate(text.charCodeAt(index - 2))
        ? index - 2
        : index - 1;
    const width = utf8Width(text.codePointAt(start)!);
    if (bytes + width > budget) break;
    bytes += width;
    index = start;
  }
  return { bytes, text: text.slice(index) };
}

function utf8Width(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
