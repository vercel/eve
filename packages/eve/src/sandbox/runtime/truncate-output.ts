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

export type TruncationDirection = "head" | "tail";

export interface TruncationMetadata {
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

export interface TruncatedText extends TruncationMetadata {
  readonly text: string;
}

export interface TruncateWithMetadataOptions {
  readonly direction?: TruncationDirection;
  readonly maxBytes?: number;
}

export function truncateHead(text: string): TruncationResult {
  return truncateByDirection(text, "head", MAX_OUTPUT_BYTES);
}

export function truncateTail(text: string): TruncationResult {
  return truncateByDirection(text, "tail", MAX_OUTPUT_BYTES);
}

export function truncateWithMetadata(
  text: string,
  options: TruncateWithMetadataOptions = {},
): TruncatedText {
  const direction = options.direction ?? "head";
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `truncateWithMetadata: maxBytes must be a non-negative integer, received ${String(maxBytes)}.`,
    );
  }
  const originalBytes = Buffer.byteLength(text, "utf8");
  const byLine = truncateByDirection(text, direction, maxBytes);
  const kept = sliceUtf8(byLine.output, maxBytes, direction);
  const keptBytes = Buffer.byteLength(kept, "utf8");
  return {
    text: kept,
    truncated: byLine.truncated || byLine.lineTruncated || kept.length < byLine.output.length,
    originalBytes,
    keptBytes,
  };
}

function sliceUtf8(text: string, maxBytes: number, direction: TruncationDirection): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  if (direction === "tail") {
    let start = bytes.byteLength - maxBytes;
    while (start < bytes.byteLength && isUtf8Continuation(bytes[start]!)) {
      start += 1;
    }
    return bytes.subarray(start).toString("utf8");
  }
  let end = maxBytes;
  while (end > 0 && isUtf8Continuation(bytes[end]!)) {
    end -= 1;
  }
  return bytes.subarray(0, end).toString("utf8");
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

function truncateByDirection(
  text: string,
  direction: TruncationDirection,
  maxBytes: number,
): TruncationResult {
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

    if (bytes + lineBytes > maxBytes && kept.length > 0) {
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
  const lastCode = line.charCodeAt(MAX_LINE_LENGTH - 1);
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? MAX_LINE_LENGTH - 1 : MAX_LINE_LENGTH;
  return line.slice(0, end) + LINE_TRUNCATION_SUFFIX;
}
