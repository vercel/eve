import { graphemeBoundaryAtOrAfter, previousGraphemeBoundary } from "#shared/text-boundaries.js";

export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

export interface OutputTruncationBudget {
  readonly maxBytes?: number;
  readonly maxLineLength?: number;
  readonly maxLines?: number;
}

export interface ResolvedOutputTruncationBudget {
  readonly maxBytes: number;
  readonly maxLineLength: number;
  readonly maxLines: number;
}

export function resolveOutputTruncationBudget(
  budget?: OutputTruncationBudget,
): ResolvedOutputTruncationBudget {
  return {
    maxBytes: resolvePositiveInt(budget?.maxBytes, MAX_OUTPUT_BYTES),
    maxLineLength: resolvePositiveInt(budget?.maxLineLength, MAX_LINE_LENGTH),
    maxLines: resolvePositiveInt(budget?.maxLines, MAX_OUTPUT_LINES),
  };
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

interface TruncationResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly lineTruncated: boolean;
  readonly totalLines: number;
  readonly outputLines: number;
}

export function truncateHead(text: string, budget?: OutputTruncationBudget): TruncationResult {
  return truncateByDirection(text, "head", resolveOutputTruncationBudget(budget));
}

export function truncateTail(text: string, budget?: OutputTruncationBudget): TruncationResult {
  return truncateByDirection(text, "tail", resolveOutputTruncationBudget(budget));
}

function truncateByDirection(
  text: string,
  direction: "head" | "tail",
  budget: ResolvedOutputTruncationBudget,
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
    i >= 0 && i < logicalLines.length && kept.length < budget.maxLines;
    i += step
  ) {
    const rawLine = logicalLines[i] ?? "";
    if (rawLine.length > budget.maxLineLength) {
      lineTruncated = true;
    }
    const line = capLineLength(rawLine, budget.maxLineLength);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;

    if (bytes + lineBytes > budget.maxBytes && kept.length > 0) {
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

export function capLineLength(line: string, maxLineLength: number = MAX_LINE_LENGTH): string {
  if (line.length <= maxLineLength) {
    return line;
  }
  const after = graphemeBoundaryAtOrAfter(line, maxLineLength);
  const cut =
    after === maxLineLength ? maxLineLength : previousGraphemeBoundary(line, maxLineLength);
  return line.slice(0, cut) + LINE_TRUNCATION_SUFFIX;
}
