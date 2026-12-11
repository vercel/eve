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

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
  direction: "head" | "tail" = "head",
): TruncatedText {
  if (Number.isNaN(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `Expected maxBytes to be a non-negative number, received ${String(maxBytes)}.`,
    );
  }
  const bytes = Buffer.from(text, "utf8");
  const originalBytes = bytes.byteLength;
  const budget = Math.floor(maxBytes);
  if (originalBytes <= budget) {
    return { text, truncated: false, originalBytes, keptBytes: originalBytes };
  }
  const kept =
    direction === "head"
      ? bytes.subarray(0, backToCodePointStart(bytes, budget))
      : bytes.subarray(forwardToCodePointStart(bytes, originalBytes - budget));
  return {
    text: kept.toString("utf8"),
    truncated: true,
    originalBytes,
    keptBytes: kept.byteLength,
  };
}

const isUtf8ContinuationByte = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

function backToCodePointStart(bytes: Uint8Array, index: number): number {
  let cut = index;
  while (cut > 0 && isUtf8ContinuationByte(bytes[cut])) cut--;
  return cut;
}

function forwardToCodePointStart(bytes: Uint8Array, index: number): number {
  let cut = index;
  while (cut < bytes.byteLength && isUtf8ContinuationByte(bytes[cut])) cut++;
  return cut;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

export function capLineLength(line: string): string {
  if (line.length <= MAX_LINE_LENGTH) {
    return line;
  }
  const end = isHighSurrogate(line.charCodeAt(MAX_LINE_LENGTH - 1))
    ? MAX_LINE_LENGTH - 1
    : MAX_LINE_LENGTH;
  return line.slice(0, end) + LINE_TRUNCATION_SUFFIX;
}
