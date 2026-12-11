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
  readonly maxLines?: number;
}

type TruncationDirection = "head" | "tail";

interface TruncationLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
}

const DEFAULT_LIMITS: TruncationLimits = {
  maxBytes: MAX_OUTPUT_BYTES,
  maxLines: MAX_OUTPUT_LINES,
};

export function truncateHead(text: string): TruncationResult {
  return truncateByDirection(text, "head", DEFAULT_LIMITS);
}

export function truncateTail(text: string): TruncationResult {
  return truncateByDirection(text, "tail", DEFAULT_LIMITS);
}

export function truncateWithMetadata(
  text: string,
  options: TruncateWithMetadataOptions = {},
): TruncatedText {
  const limits: TruncationLimits = {
    maxBytes: resolveBudget("maxBytes", options.maxBytes, MAX_OUTPUT_BYTES),
    maxLines: resolveBudget("maxLines", options.maxLines, MAX_OUTPUT_LINES),
  };
  const result = truncateByDirection(text, options.direction ?? "tail", limits);
  return {
    keptBytes: Buffer.byteLength(result.output, "utf8"),
    originalBytes: Buffer.byteLength(text, "utf8"),
    text: result.output,
    truncated: result.truncated || result.lineTruncated,
  };
}

function resolveBudget(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!(value >= 0)) {
    throw new RangeError(
      `truncateWithMetadata: ${name} must be a non-negative number or Infinity, received ${String(value)}.`,
    );
  }
  return Math.floor(value);
}

function truncateByDirection(
  text: string,
  direction: TruncationDirection,
  limits: TruncationLimits,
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
  let partialLine = false;

  const lastIndex = logicalLines.length - 1;
  const start = fromStart ? 0 : lastIndex;
  const step = fromStart ? 1 : -1;

  for (
    let i = start;
    i >= 0 && i < logicalLines.length && kept.length < limits.maxLines;
    i += step
  ) {
    const rawLine = logicalLines[i] ?? "";
    if (rawLine.length > MAX_LINE_LENGTH) {
      lineTruncated = true;
    }
    const line = capLineLength(rawLine);
    const newlineBytes = fromStart
      ? (kept.length > 0 ? 1 : 0) + (i === lastIndex && hasTrailingNewline ? 1 : 0)
      : kept.length > 0 || hasTrailingNewline
        ? 1
        : 0;
    const lineBytes = Buffer.byteLength(line, "utf8") + newlineBytes;

    if (bytes + lineBytes > limits.maxBytes) {
      if (kept.length === 0) {
        const available = limits.maxBytes - (fromStart ? 0 : newlineBytes);
        if (available > 0) {
          const partial = sliceUtf8(line, available, direction);
          if (partial.length > 0) {
            kept.push(partial);
            partialLine = true;
          }
        }
      }
      break;
    }

    kept.push(line);
    bytes += lineBytes;
  }

  if (!fromStart) {
    kept.reverse();
  }

  const truncated = partialLine || kept.length < totalLines;
  const preserveTrailingNewline =
    hasTrailingNewline && kept.length > 0 && (!fromStart || !truncated);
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

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function sliceUtf8(line: string, maxBytes: number, direction: TruncationDirection): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= maxBytes) {
    return line;
  }
  if (direction === "head") {
    let end = maxBytes;
    while (end > 0 && isUtf8Continuation(bytes[end])) {
      end--;
    }
    return bytes.subarray(0, end).toString("utf8");
  }
  let start = bytes.length - maxBytes;
  while (start < bytes.length && isUtf8Continuation(bytes[start])) {
    start++;
  }
  return bytes.subarray(start).toString("utf8");
}
