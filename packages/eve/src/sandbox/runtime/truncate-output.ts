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

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export interface ByteTruncationResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

export interface ByteTruncationOptions {
  readonly maxBytes?: number;
  readonly direction?: "head" | "tail";
}

export function truncateUtf8Bytes(
  text: string,
  options: ByteTruncationOptions = {},
): ByteTruncationResult {
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `truncateUtf8Bytes: maxBytes must be a non-negative integer, received ${String(maxBytes)}`,
    );
  }
  const buffer = Buffer.from(text, "utf8");
  const originalBytes = buffer.byteLength;
  if (originalBytes <= maxBytes) {
    return {
      output: buffer.toString("utf8"),
      truncated: false,
      originalBytes,
      keptBytes: originalBytes,
    };
  }
  const kept =
    options.direction === "tail"
      ? buffer.subarray(tailStart(buffer, originalBytes - maxBytes))
      : buffer.subarray(0, headEnd(buffer, maxBytes));
  return {
    output: kept.toString("utf8"),
    truncated: true,
    originalBytes,
    keptBytes: kept.byteLength,
  };
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function headEnd(buffer: Buffer, end: number): number {
  let boundary = end;
  while (boundary > 0 && isContinuationByte(buffer[boundary])) {
    boundary--;
  }
  return boundary;
}

function tailStart(buffer: Buffer, start: number): number {
  let boundary = start;
  while (boundary < buffer.byteLength && isContinuationByte(buffer[boundary])) {
    boundary++;
  }
  return boundary;
}
