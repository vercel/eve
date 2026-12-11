export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

type TruncationDirection = "head" | "tail";

interface TruncationLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
}

const DEFAULT_LIMITS: TruncationLimits = {
  maxBytes: MAX_OUTPUT_BYTES,
  maxLines: MAX_OUTPUT_LINES,
};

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

export interface TruncatedText {
  readonly text: string;
  readonly metadata: TruncationMetadata;
}

export interface TruncateWithMetadataOptions {
  readonly direction: TruncationDirection;
  readonly maxBytes?: number;
  readonly maxLines?: number;
}

export function truncateHead(text: string): TruncationResult {
  return truncateByDirection(text, "head", DEFAULT_LIMITS);
}

export function truncateTail(text: string): TruncationResult {
  return truncateByDirection(text, "tail", DEFAULT_LIMITS);
}

export function truncateWithMetadata(
  text: string,
  options: TruncateWithMetadataOptions,
): TruncatedText {
  const limits: TruncationLimits = {
    maxBytes: assertBudget("maxBytes", options.maxBytes ?? MAX_OUTPUT_BYTES),
    maxLines: assertBudget("maxLines", options.maxLines ?? MAX_OUTPUT_LINES),
  };
  const result = truncateByDirection(text, options.direction, limits);
  return {
    text: result.output,
    metadata: {
      truncated: result.truncated || result.lineTruncated,
      originalBytes: Buffer.byteLength(text, "utf8"),
      keptBytes: Buffer.byteLength(result.output, "utf8"),
    },
  };
}

function assertBudget(name: "maxBytes" | "maxLines", value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `truncateWithMetadata: ${name} must be a non-negative safe integer, received ${String(value)}.`,
    );
  }
  return value;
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

  const start = fromStart ? 0 : logicalLines.length - 1;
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
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;

    if (bytes + lineBytes > limits.maxBytes) {
      break;
    }

    kept.push(line);
    bytes += lineBytes;
  }

  if (!fromStart) {
    kept.reverse();
  }

  const truncated = kept.length < totalLines;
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
