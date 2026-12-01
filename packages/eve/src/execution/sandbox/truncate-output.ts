export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;
export const MAX_LINE_LENGTH = 2000;

interface TruncationResult {
  readonly output: string;
  readonly truncated: boolean;
  readonly lineTruncated: boolean;
  readonly totalLines: number;
  readonly outputLines: number;
}

export const truncateHead = (text: string): TruncationResult => truncateByDirection(text, true);
export const truncateTail = (text: string): TruncationResult => truncateByDirection(text, false);

function truncateByDirection(text: string, fromStart: boolean): TruncationResult {
  if (text.length === 0) {
    return { output: "", outputLines: 0, totalLines: 0, truncated: false, lineTruncated: false };
  }
  const rawLines = text.split("\n");
  const hasTrailingNewline = rawLines[rawLines.length - 1] === "";
  const logicalLines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
  const kept: string[] = [];
  let bytes = 0;
  let lineTruncated = false;

  for (
    let i = fromStart ? 0 : logicalLines.length - 1;
    i >= 0 && i < logicalLines.length && kept.length < MAX_OUTPUT_LINES;
    i += fromStart ? 1 : -1
  ) {
    const rawLine = logicalLines[i] ?? "";
    if (rawLine.length > MAX_LINE_LENGTH) lineTruncated = true;
    const line = capLineLength(rawLine);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + lineBytes > MAX_OUTPUT_BYTES && kept.length > 0) break;
    kept.push(line);
    bytes += lineBytes;
  }
  if (!fromStart) kept.reverse();

  const truncated = kept.length < logicalLines.length;
  return {
    output: kept.join("\n") + (hasTrailingNewline && (!fromStart || !truncated) ? "\n" : ""),
    outputLines: kept.length,
    totalLines: logicalLines.length,
    truncated,
    lineTruncated,
  };
}

export function capLineLength(line: string): string {
  return line.length <= MAX_LINE_LENGTH ? line : `${line.slice(0, MAX_LINE_LENGTH)} [truncated]`;
}
