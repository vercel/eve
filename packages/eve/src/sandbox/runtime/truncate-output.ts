export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

type TruncationDirection = "head" | "tail";

interface TruncationResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly lineTruncated: boolean;
  readonly totalLines: number;
  readonly outputLines: number;
}

export interface TruncationMetadata {
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

export interface TruncatedOutput extends TruncationMetadata {
  readonly output: string;
}

export interface TruncateOutputOptions {
  readonly direction: TruncationDirection;
  readonly maxBytes?: number;
}

export function truncateHead(text: string): TruncationResult {
  return truncateByDirection(text, "head", MAX_OUTPUT_BYTES);
}

export function truncateTail(text: string): TruncationResult {
  return truncateByDirection(text, "tail", MAX_OUTPUT_BYTES);
}

export function truncateOutput(text: string, options: TruncateOutputOptions): TruncatedOutput {
  const maxBytes = outputByteBudget(options.maxBytes);
  const lines = truncateByDirection(text, options.direction, maxBytes);
  const lineBytes = Buffer.byteLength(lines.output, "utf8");
  const clamped = lineBytes > maxBytes;
  const output = clamped ? clampUtf8Bytes(lines.output, maxBytes, options.direction) : lines.output;
  return {
    keptBytes: clamped ? Buffer.byteLength(output, "utf8") : lineBytes,
    originalBytes: Buffer.byteLength(text, "utf8"),
    output,
    truncated: lines.truncated || lines.lineTruncated || clamped,
  };
}

function outputByteBudget(maxBytes: number | undefined): number {
  if (maxBytes === undefined) {
    return MAX_OUTPUT_BYTES;
  }
  if (!(maxBytes >= 0)) {
    throw new RangeError(
      `truncateOutput maxBytes must be a non-negative number, received ${String(maxBytes)}.`,
    );
  }
  return Math.floor(maxBytes);
}

function clampUtf8Bytes(text: string, maxBytes: number, direction: TruncationDirection): string {
  const bytes = Buffer.from(text, "utf8");
  if (direction === "head") {
    let end = maxBytes;
    while (end > 0 && isUtf8ContinuationByte(bytes[end] ?? 0)) {
      end--;
    }
    return bytes.subarray(0, end).toString("utf8");
  }
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && isUtf8ContinuationByte(bytes[start] ?? 0)) {
    start++;
  }
  return bytes.subarray(start).toString("utf8");
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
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
  const end = isHighSurrogate(line.charCodeAt(MAX_LINE_LENGTH - 1))
    ? MAX_LINE_LENGTH - 1
    : MAX_LINE_LENGTH;
  return line.slice(0, end) + LINE_TRUNCATION_SUFFIX;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
