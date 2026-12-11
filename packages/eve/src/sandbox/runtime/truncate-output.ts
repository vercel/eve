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
  readonly text: string;
}

export interface TruncateOutputOptions {
  readonly direction: TruncationDirection;
  readonly maxBytes?: number;
  readonly maxLines?: number;
}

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

export function truncateOutput(text: string, options: TruncateOutputOptions): TruncatedOutput {
  const maxBytes = assertBudget("maxBytes", options.maxBytes ?? MAX_OUTPUT_BYTES);
  const maxLines = assertBudget("maxLines", options.maxLines ?? MAX_OUTPUT_LINES);
  const result = truncateByDirection(text, options.direction, { maxBytes, maxLines });
  return {
    text: result.output,
    truncated: result.truncated || result.lineTruncated,
    originalBytes: Buffer.byteLength(text, "utf8"),
    keptBytes: Buffer.byteLength(result.output, "utf8"),
  };
}

function assertBudget(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `truncateOutput ${name} must be a non-negative safe integer; received ${String(value)}.`,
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
      if (kept.length === 0) {
        return partialLineResult(line, fromStart, hasTrailingNewline, limits.maxBytes, {
          totalLines,
          lineTruncated,
        });
      }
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

function partialLineResult(
  line: string,
  fromStart: boolean,
  hasTrailingNewline: boolean,
  maxBytes: number,
  counts: { readonly totalLines: number; readonly lineTruncated: boolean },
): TruncationResult {
  const newline = !fromStart && hasTrailingNewline && maxBytes > 0 ? "\n" : "";
  const budget = maxBytes - newline.length;
  const content = fromStart ? utf8Prefix(line, budget) : utf8Suffix(line, budget);
  const output = content + newline;
  return {
    output,
    outputLines: output.length > 0 ? 1 : 0,
    totalLines: counts.totalLines,
    truncated: true,
    lineTruncated: counts.lineTruncated,
  };
}

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const charBytes = utf8CodePointBytes(char);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += char.length;
  }
  return value.slice(0, end);
}

function utf8Suffix(value: string, maxBytes: number): string {
  const chars = Array.from(value);
  let bytes = 0;
  let start = value.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const char = chars[i]!;
    const charBytes = utf8CodePointBytes(char);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    start -= char.length;
  }
  return value.slice(start);
}

function utf8CodePointBytes(char: string): number {
  const codePoint = char.codePointAt(0) ?? 0;
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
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
