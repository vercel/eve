export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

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

export function truncateWithMetadata(
  text: string,
  options: TruncateWithMetadataOptions = {},
): TruncatedText {
  const direction = options.direction ?? "tail";
  const maxBytes = assertByteBudget(options.maxBytes ?? MAX_OUTPUT_BYTES);
  const byLines = truncateByDirection(text, direction);
  const capped = capUtf8Bytes(byLines.output, maxBytes, direction);
  const keptBytes = Buffer.byteLength(capped, "utf8");
  return {
    keptBytes,
    originalBytes: Buffer.byteLength(text, "utf8"),
    text: capped,
    truncated: byLines.truncated || byLines.lineTruncated || capped !== byLines.output,
  };
}

function assertByteBudget(maxBytes: number): number {
  if (Number.isNaN(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `truncateWithMetadata maxBytes must be a non-negative number of bytes; received ${maxBytes}.`,
    );
  }
  return Math.floor(maxBytes);
}

function capUtf8Bytes(text: string, maxBytes: number, direction: TruncationDirection): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const bytes = Buffer.from(text, "utf8");
  if (direction === "head") {
    let end = maxBytes;
    while (end > 0 && isUtf8Continuation(bytes[end])) end--;
    return bytes.subarray(0, end).toString("utf8");
  }
  let start = bytes.length - maxBytes;
  while (start < bytes.length && isUtf8Continuation(bytes[start])) start++;
  return bytes.subarray(start).toString("utf8");
}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function truncateByDirection(text: string, direction: TruncationDirection): TruncationResult {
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

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}
