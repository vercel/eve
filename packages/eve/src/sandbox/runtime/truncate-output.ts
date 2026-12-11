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

export interface TruncatedOutput {
  readonly output: string;
  readonly metadata: TruncationMetadata;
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
): TruncatedOutput {
  const direction = options.direction ?? "tail";
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES;
  assertByteBudget(maxBytes);
  const byLines = truncateByDirection(text, direction, maxBytes);
  const output = clipToUtf8Bytes(byLines.output, maxBytes, direction);
  return {
    output,
    metadata: {
      truncated: byLines.truncated || byLines.lineTruncated || output !== byLines.output,
      originalBytes: Buffer.byteLength(text, "utf8"),
      keptBytes: Buffer.byteLength(output, "utf8"),
    },
  };
}

function assertByteBudget(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `truncateWithMetadata maxBytes must be a non-negative integer, received ${String(maxBytes)}.`,
    );
  }
}

function clipToUtf8Bytes(text: string, maxBytes: number, direction: TruncationDirection): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const codePoints = Array.from(text);
  if (direction === "tail") {
    codePoints.reverse();
  }
  const kept: string[] = [];
  let bytes = 0;
  for (const codePoint of codePoints) {
    const size = Buffer.byteLength(codePoint, "utf8");
    if (bytes + size > maxBytes) {
      break;
    }
    kept.push(codePoint);
    bytes += size;
  }
  if (direction === "tail") {
    kept.reverse();
  }
  return kept.join("");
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
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const trailingNewlineBytes = hasTrailingNewline && i === logicalLines.length - 1 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8") + separatorBytes + trailingNewlineBytes;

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
