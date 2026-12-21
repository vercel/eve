import { graphemeBoundaryAtOrAfter, previousGraphemeBoundary } from "#shared/text-boundaries.js";

const SEGMENT_WINDOW_LOOKBEHIND = 256;
const SEGMENT_WINDOW_LOOKAHEAD = 64;

function isRegionalIndicatorAt(text: string, index: number): boolean {
  if (index < 0 || index + 1 >= text.length) return false;
  if (text.charCodeAt(index) !== 0xd83c) return false;
  const low = text.charCodeAt(index + 1);
  return low >= 0xdde6 && low <= 0xddff;
}

function graphemeBoundaryAtOrBefore(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length));
  if (clamped === 0 || clamped === text.length) return clamped;
  const prev = text.charCodeAt(clamped - 1);
  const next = text.charCodeAt(clamped);
  if (prev < 0x80 && next < 0x80 && !(prev === 0x0d && next === 0x0a)) return clamped;

  let windowStart = Math.max(0, clamped - SEGMENT_WINDOW_LOOKBEHIND);
  if (
    windowStart > 0 &&
    text.charCodeAt(windowStart) >= 0xdc00 &&
    text.charCodeAt(windowStart) <= 0xdfff
  ) {
    windowStart -= 1;
  }
  while (
    windowStart > 0 &&
    (isRegionalIndicatorAt(text, windowStart) || isRegionalIndicatorAt(text, windowStart - 2))
  ) {
    windowStart = Math.max(0, windowStart - 2);
  }
  const windowEnd = Math.min(text.length, clamped + SEGMENT_WINDOW_LOOKAHEAD);
  const windowText = text.slice(windowStart, windowEnd);
  const localOffset = clamped - windowStart;
  const after = graphemeBoundaryAtOrAfter(windowText, localOffset);
  if (after === localOffset) return clamped;
  const prevBoundary = previousGraphemeBoundary(windowText, localOffset);
  if (prevBoundary > 0 || windowStart === 0) return windowStart + prevBoundary;

  const prefix = text.slice(0, windowEnd);
  const prefixAfter = graphemeBoundaryAtOrAfter(prefix, clamped);
  return prefixAfter === clamped ? clamped : previousGraphemeBoundary(prefix, clamped);
}

function hardCutWithinBudget(text: string, budget: number): number {
  if (budget <= 0) return 0;
  if (budget >= text.length) return text.length;
  const prev = text.charCodeAt(budget - 1);
  if (prev >= 0xd800 && prev <= 0xdbff && budget > 1) return budget - 1;
  return budget;
}

export function truncate(value: string, maxLength: number, ellipsis = "..."): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  if (maxLength <= ellipsis.length) {
    return ellipsis.slice(0, maxLength);
  }
  const budget = maxLength - ellipsis.length;
  const cut = graphemeBoundaryAtOrBefore(value, budget);
  return `${value.slice(0, cut).trimEnd()}${ellipsis}`;
}

export function chunk<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

interface FenceState {
  readonly marker: string;
  readonly opener: string;
}

function parseFenceLine(
  line: string,
): { readonly info: string; readonly marker: string } | undefined {
  if (line.includes("\r") || line.includes("\n")) return undefined;
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") {
    index += 1;
  }
  const fenceChar = line[index];
  if (fenceChar !== "`" && fenceChar !== "~") return undefined;
  let end = index;
  while (end < line.length && line[end] === fenceChar) {
    end += 1;
  }
  if (end - index < 3) return undefined;
  return { info: line.slice(end), marker: line.slice(index, end) };
}

function updateFenceState(line: string, current: FenceState | undefined): FenceState | undefined {
  const parsed = parseFenceLine(line);
  if (parsed === undefined) return current;
  const { info, marker } = parsed;
  if (current === undefined) {
    if (marker[0] === "`" && info.includes("`")) return undefined;
    return { marker, opener: `${marker}${info.trimEnd()}` };
  }
  if (
    marker[0] === current.marker[0] &&
    marker.length >= current.marker.length &&
    info.trim().length === 0
  ) {
    return undefined;
  }
  return current;
}

function scanFenceState(text: string, initial: FenceState | undefined): FenceState | undefined {
  let state = initial;
  for (const line of text.split(/\r?\n/)) {
    state = updateFenceState(line, state);
  }
  return state;
}

function findSplitOffset(
  text: string,
  budget: number,
  options?: { readonly minSplitRatio?: number; readonly preferBlankLine?: boolean },
): number {
  const safeLimit = graphemeBoundaryAtOrBefore(text, budget);
  if (safeLimit === 0) {
    return hardCutWithinBudget(text, budget);
  }
  const minCut =
    options?.minSplitRatio !== undefined ? Math.floor(budget * options.minSplitRatio) : 0;
  let cut = options?.preferBlankLine ? text.lastIndexOf("\n\n", safeLimit) : -1;
  if (cut <= minCut) cut = text.lastIndexOf("\n", safeLimit);
  if (cut <= minCut) cut = text.lastIndexOf(" ", safeLimit);
  if (cut <= minCut) return safeLimit;
  const aligned = graphemeBoundaryAtOrBefore(text, cut);
  return aligned > minCut ? aligned : safeLimit;
}

function stripLeadingNewline(text: string): string {
  if (text.startsWith("\r\n")) return text.slice(2);
  if (text.startsWith("\n")) return text.slice(1);
  return text;
}

function trimTrailingHorizontalWhitespace(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

export function splitMessageText(
  content: string,
  maxLength: number,
  options?: { readonly minSplitRatio?: number; readonly preferBlankLine?: boolean },
): readonly string[] {
  if (!Number.isInteger(maxLength) || maxLength <= 0) {
    throw new RangeError(`maxLength must be a positive integer, got ${maxLength}.`);
  }
  if (content.length <= maxLength) return [content];

  const chunks: string[] = [];
  let rest = content;
  let activeFence: FenceState | undefined;

  const maxFenceOverhead = Math.floor(maxLength / 2);

  while (rest.length > 0) {
    const reopenPrefix =
      activeFence !== undefined &&
      activeFence.opener.length + 1 + activeFence.marker.length + 1 <= maxFenceOverhead
        ? `${activeFence.opener}\n`
        : "";
    if (reopenPrefix.length + rest.length <= maxLength) {
      chunks.push(`${reopenPrefix}${rest}`);
      break;
    }

    const available = maxLength - reopenPrefix.length;
    let cut = findSplitOffset(rest, available, options);
    let candidate = rest.slice(0, cut);
    let fenceAfter = scanFenceState(candidate, activeFence);

    const canCloseFence =
      fenceAfter !== undefined &&
      reopenPrefix.length + fenceAfter.marker.length + 1 <= maxFenceOverhead;
    if (fenceAfter !== undefined && canCloseFence) {
      const closingSuffix = `\n${fenceAfter.marker}`;
      const fencedBudget = available - closingSuffix.length;
      if (fencedBudget > 0) {
        cut = findSplitOffset(rest, fencedBudget, options);
        candidate = rest.slice(0, cut);
        fenceAfter = scanFenceState(candidate, activeFence);
      }
    }

    const body =
      fenceAfter !== undefined ? trimTrailingHorizontalWhitespace(candidate) : candidate.trimEnd();
    const closingSuffix =
      fenceAfter !== undefined &&
      reopenPrefix.length + fenceAfter.marker.length + 1 <= maxFenceOverhead &&
      reopenPrefix.length + body.length + fenceAfter.marker.length + 1 <= maxLength
        ? `\n${fenceAfter.marker}`
        : "";
    chunks.push(`${reopenPrefix}${body}${closingSuffix}`);

    const tail = rest.slice(cut);
    rest = fenceAfter !== undefined ? stripLeadingNewline(tail) : tail.trimStart();
    const canReopenNext =
      fenceAfter !== undefined &&
      fenceAfter.opener.length + 1 + fenceAfter.marker.length + 1 <= maxFenceOverhead;
    activeFence = closingSuffix.length > 0 && canReopenNext ? fenceAfter : undefined;
  }

  return chunks;
}
