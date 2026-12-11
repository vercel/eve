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

export interface TruncationBudget {
  readonly maxBytes?: number;
  readonly maxLines?: number;
}

export interface TruncatedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

interface ResolvedBudget {
  readonly maxBytes: number;
  readonly maxLines: number;
}

const DEFAULT_BUDGET: ResolvedBudget = {
  maxBytes: MAX_OUTPUT_BYTES,
  maxLines: MAX_OUTPUT_LINES,
};

export function truncateHead(text: string): TruncationResult {
  return truncateByDirection(text, "head", DEFAULT_BUDGET);
}

export function truncateTail(text: string): TruncationResult {
  return truncateByDirection(text, "tail", DEFAULT_BUDGET);
}

export function truncateWithMetadata(
  text: string,
  direction: TruncationDirection,
  budget: TruncationBudget = {},
): TruncatedText {
  const result = truncateByDirection(text, direction, {
    maxBytes: resolveLimit("maxBytes", budget.maxBytes, MAX_OUTPUT_BYTES),
    maxLines: resolveLimit("maxLines", budget.maxLines, MAX_OUTPUT_LINES),
  });
  return {
    text: result.output,
    truncated: result.truncated || result.lineTruncated,
    originalBytes: Buffer.byteLength(text, "utf8"),
    keptBytes: Buffer.byteLength(result.output, "utf8"),
  };
}

function resolveLimit(name: keyof TruncationBudget, value: number | undefined, fallback: number) {
  if (value === undefined) {
    return fallback;
  }
  if (Number.isNaN(value) || value < 0) {
    throw new RangeError(
      `truncateWithMetadata ${name} must be a non-negative number or Infinity; received ${value}.`,
    );
  }
  return Math.floor(value);
}

function truncateByDirection(
  text: string,
  direction: TruncationDirection,
  budget: ResolvedBudget,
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
  const lastIndex = logicalLines.length - 1;

  const kept: string[] = [];
  let bytes = 0;
  let lineTruncated = false;

  const start = fromStart ? 0 : lastIndex;
  const step = fromStart ? 1 : -1;

  for (let i = start; i >= 0 && i <= lastIndex && kept.length < budget.maxLines; i += step) {
    const rawLine = logicalLines[i] ?? "";
    const line = capLineLength(rawLine);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    const endsWithNewline = hasTrailingNewline && (!fromStart || i === lastIndex);
    const byteAllowance = budget.maxBytes + (endsWithNewline ? 0 : 1);

    if (bytes + lineBytes > byteAllowance) {
      break;
    }

    if (line !== rawLine) {
      lineTruncated = true;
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
