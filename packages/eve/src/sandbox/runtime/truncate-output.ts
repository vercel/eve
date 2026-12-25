import { graphemeBoundaryAtOrAfter, previousGraphemeBoundary } from "#shared/text-boundaries.js";

export const MAX_OUTPUT_LINES = 2000;

export const MAX_OUTPUT_BYTES = 50 * 1024;

export const HEAD_OUTPUT_LINES = Math.floor(MAX_OUTPUT_LINES * 0.4);

export const HEAD_OUTPUT_BYTES = Math.floor(MAX_OUTPUT_BYTES * 0.4);

export const TAIL_OUTPUT_LINES = MAX_OUTPUT_LINES - HEAD_OUTPUT_LINES;

export const TAIL_OUTPUT_BYTES = MAX_OUTPUT_BYTES - HEAD_OUTPUT_BYTES;

export const MAX_LINE_LENGTH = 2000;

const LINE_TRUNCATION_SUFFIX = " [truncated]";

export interface TruncationResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly lineTruncated: boolean;
  readonly totalLines: number;
  readonly outputLines: number;
}

export interface HeadTailTruncationResult extends TruncationResult {
  readonly headLines: number;
  readonly tailLines: number;
}

export function truncateHead(
  text: string,
  limits: { readonly maxBytes?: number; readonly maxLines?: number } = {},
): TruncationResult {
  return truncateByDirection(text, "head", limits);
}

export function truncateTail(
  text: string,
  limits: { readonly maxBytes?: number; readonly maxLines?: number } = {},
): TruncationResult {
  return truncateByDirection(text, "tail", limits);
}

export function truncateHeadTail(text: string): HeadTailTruncationResult {
  if (text.length === 0) {
    return {
      headLines: 0,
      lineTruncated: false,
      output: "",
      outputLines: 0,
      tailLines: 0,
      totalLines: 0,
      truncated: false,
    };
  }
  const rawLines = text.split("\n");
  const hasTrailingNewline = rawLines[rawLines.length - 1] === "";
  const logicalLines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
  const totalLines = logicalLines.length;

  const fullFit = fitAllLines(logicalLines);
  if (fullFit !== undefined) {
    return {
      headLines: totalLines,
      lineTruncated: fullFit.lineTruncated,
      output: fullFit.lines.join("\n") + (hasTrailingNewline ? "\n" : ""),
      outputLines: totalLines,
      tailLines: 0,
      totalLines,
      truncated: false,
    };
  }

  let lineTruncated = false;
  const headKept: string[] = [];
  let headBytes = 0;
  for (let i = 0; i < logicalLines.length && headKept.length < HEAD_OUTPUT_LINES; i++) {
    const rawLine = logicalLines[i] ?? "";
    if (rawLine.length > MAX_LINE_LENGTH) lineTruncated = true;
    const line = capLineLength(rawLine);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (headBytes + lineBytes > HEAD_OUTPUT_BYTES && headKept.length > 0) break;
    headKept.push(line);
    headBytes += lineBytes;
  }

  const tailKept: string[] = [];
  let tailBytes = 0;
  for (
    let i = logicalLines.length - 1;
    i >= headKept.length && tailKept.length < TAIL_OUTPUT_LINES;
    i--
  ) {
    const rawLine = logicalLines[i] ?? "";
    if (rawLine.length > MAX_LINE_LENGTH) lineTruncated = true;
    const line = capLineLength(rawLine);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (tailBytes + lineBytes > TAIL_OUTPUT_BYTES && tailKept.length > 0) break;
    tailKept.push(line);
    tailBytes += lineBytes;
  }
  tailKept.reverse();

  const omittedLines = totalLines - headKept.length - tailKept.length;
  if (omittedLines <= 0) {
    const combined = [...headKept, ...tailKept];
    return {
      headLines: combined.length,
      lineTruncated,
      output: combined.join("\n") + (hasTrailingNewline ? "\n" : ""),
      outputLines: combined.length,
      tailLines: 0,
      totalLines,
      truncated: false,
    };
  }

  const divider = `... [${omittedLines} lines omitted] ...`;
  const parts = tailKept.length > 0 ? [...headKept, divider, ...tailKept] : [...headKept, divider];
  const output = parts.join("\n") + (hasTrailingNewline ? "\n" : "");
  return {
    headLines: headKept.length,
    lineTruncated,
    output,
    outputLines: headKept.length + tailKept.length,
    tailLines: tailKept.length,
    totalLines,
    truncated: true,
  };
}

export function formatHeadTailSlices(input: {
  readonly headText: string;
  readonly tailText: string;
  readonly omittedLines?: number;
  readonly trimPartialBoundaries?: boolean;
}): HeadTailTruncationResult {
  let headRaw = input.headText;
  let tailRaw = input.tailText;

  if (input.trimPartialBoundaries === true) {
    if (!headRaw.endsWith("\n")) {
      const lastNl = headRaw.lastIndexOf("\n");
      if (lastNl !== -1) {
        headRaw = headRaw.slice(0, lastNl + 1);
      }
    }
    const firstNl = tailRaw.indexOf("\n");
    if (firstNl !== -1 && firstNl + 1 < tailRaw.length) {
      tailRaw = tailRaw.slice(firstNl + 1);
    }
  }

  const head = truncateHead(headRaw, {
    maxBytes: HEAD_OUTPUT_BYTES,
    maxLines: HEAD_OUTPUT_LINES,
  });
  const tail = truncateTail(tailRaw, {
    maxBytes: TAIL_OUTPUT_BYTES,
    maxLines: TAIL_OUTPUT_LINES,
  });

  const divider =
    input.omittedLines !== undefined && input.omittedLines > 0
      ? `... [${input.omittedLines} lines omitted] ...`
      : "... [middle output omitted] ...";

  const headClean = head.output.endsWith("\n") ? head.output.slice(0, -1) : head.output;
  const tailHasTrailingNewline = tail.output.endsWith("\n");
  const tailClean = tailHasTrailingNewline ? tail.output.slice(0, -1) : tail.output;

  const segments: string[] = [];
  if (headClean.length > 0) segments.push(headClean);
  segments.push(divider);
  if (tailClean.length > 0) segments.push(tailClean);
  const output = segments.join("\n") + (tailHasTrailingNewline ? "\n" : "");

  return {
    headLines: head.outputLines,
    lineTruncated: head.lineTruncated || tail.lineTruncated,
    output,
    outputLines: head.outputLines + tail.outputLines,
    tailLines: tail.outputLines,
    totalLines: head.outputLines + tail.outputLines + (input.omittedLines ?? 0),
    truncated: true,
  };
}

function fitAllLines(
  logicalLines: readonly string[],
): { readonly lineTruncated: boolean; readonly lines: readonly string[] } | undefined {
  if (logicalLines.length > MAX_OUTPUT_LINES) return undefined;
  const lines: string[] = [];
  let bytes = 0;
  let lineTruncated = false;
  for (const rawLine of logicalLines) {
    if (rawLine.length > MAX_LINE_LENGTH) lineTruncated = true;
    const line = capLineLength(rawLine);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + lineBytes > MAX_OUTPUT_BYTES && lines.length > 0) return undefined;
    lines.push(line);
    bytes += lineBytes;
  }
  return { lineTruncated, lines };
}

function truncateByDirection(
  text: string,
  direction: "head" | "tail",
  limits: { readonly maxBytes?: number; readonly maxLines?: number } = {},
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
  const maxLines = limits.maxLines ?? MAX_OUTPUT_LINES;
  const maxBytes = limits.maxBytes ?? MAX_OUTPUT_BYTES;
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

  for (let i = start; i >= 0 && i < logicalLines.length && kept.length < maxLines; i += step) {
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
  const after = graphemeBoundaryAtOrAfter(line, MAX_LINE_LENGTH);
  const cut =
    after === MAX_LINE_LENGTH ? MAX_LINE_LENGTH : previousGraphemeBoundary(line, MAX_LINE_LENGTH);
  return line.slice(0, cut) + LINE_TRUNCATION_SUFFIX;
}
