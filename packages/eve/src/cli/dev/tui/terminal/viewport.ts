import { sliceVisible, stripAnsi, visibleLength } from "#shared/terminal-text.js";

export interface ViewportPoint {
  readonly line: number;
  readonly column: number;
}

export interface ViewportSelection {
  readonly anchor: ViewportPoint;
  readonly head: ViewportPoint;
  readonly dragging: boolean;
}

export interface ViewportSlice {
  readonly rows: readonly string[];
  readonly startLine: number;
  readonly hiddenBelow: number;
  readonly maxScroll: number;
}

export class ViewportScroll {
  #anchorTop?: number;
  #lastMaxScroll = 0;

  get anchorTop(): number | undefined {
    return this.#anchorTop;
  }

  get isPinned(): boolean {
    return this.#anchorTop === undefined;
  }

  setAnchor(anchorTop: number | undefined): void {
    this.#anchorTop = anchorTop === undefined ? undefined : Math.max(0, anchorTop);
  }

  scrollUp(lines: number, maxScroll = this.#lastMaxScroll): boolean {
    const step = Math.max(0, lines);
    if (step === 0 || maxScroll <= 0) return false;
    const current =
      this.#anchorTop === undefined ? maxScroll : Math.min(this.#anchorTop, maxScroll);
    const next = Math.max(0, current - step);
    if (next === current && this.#anchorTop !== undefined) return false;
    this.#anchorTop = next;
    return true;
  }

  scrollDown(lines: number, maxScroll = this.#lastMaxScroll): boolean {
    const step = Math.max(0, lines);
    if (step === 0 || this.#anchorTop === undefined) return false;
    const next = this.#anchorTop + step;
    if (next >= maxScroll) {
      this.#anchorTop = undefined;
      return true;
    }
    this.#anchorTop = next;
    return true;
  }

  scrollToBottom(): boolean {
    if (this.#anchorTop === undefined) return false;
    this.#anchorTop = undefined;
    return true;
  }

  slice(contentRows: readonly string[], viewportHeight: number): ViewportSlice {
    const height = Math.max(0, viewportHeight);
    const maxScroll = Math.max(0, contentRows.length - height);
    this.#lastMaxScroll = maxScroll;
    if (this.#anchorTop !== undefined && this.#anchorTop >= maxScroll) {
      this.#anchorTop = undefined;
    }
    const startLine = this.#anchorTop === undefined ? maxScroll : this.#anchorTop;
    const end = Math.min(contentRows.length, startLine + height);
    return {
      rows: contentRows.slice(startLine, end),
      startLine,
      hiddenBelow: contentRows.length - end,
      maxScroll,
    };
  }
}

export function orderedSelection(selection: ViewportSelection): {
  readonly start: ViewportPoint;
  readonly end: ViewportPoint;
} {
  const { anchor, head } = selection;
  if (anchor.line < head.line || (anchor.line === head.line && anchor.column <= head.column)) {
    return { start: anchor, end: head };
  }
  return { start: head, end: anchor };
}

export function highlightViewportRow(
  row: string,
  line: number,
  selection: ViewportSelection,
  width: number,
): string {
  const { start, end } = orderedSelection(selection);
  if (line < start.line || line > end.line) return row;
  const from = line === start.line ? start.column : 0;
  const to = line === end.line ? end.column + 1 : width;
  const rowWidth = visibleLength(row);
  const padded = rowWidth < to ? row + " ".repeat(to - rowWidth) : row;
  const prefix = sliceVisible(padded, from);
  const withSelection = sliceVisible(padded, to);
  const middle = withSelection.slice(prefix.length);
  const suffix = padded.slice(withSelection.length);
  if (middle.length === 0) return row;
  const inverted = middle.replaceAll("\x1b[0m", "\x1b[0m\x1b[7m");
  return `${prefix}\x1b[7m${inverted}\x1b[27m${suffix}`;
}

export function extractSelectedText(
  contentRows: readonly string[],
  selection: ViewportSelection,
): string {
  const { start, end } = orderedSelection(selection);
  const lines: string[] = [];
  for (
    let line = Math.max(0, start.line);
    line <= Math.min(contentRows.length - 1, end.line);
    line += 1
  ) {
    const plain = stripAnsi(contentRows[line] ?? "");
    const from = line === start.line ? start.column : 0;
    const to = line === end.line ? end.column + 1 : visibleLength(plain);
    const before = sliceVisible(plain, from);
    const through = sliceVisible(plain, to);
    lines.push(through.slice(before.length).trimEnd());
  }
  return lines.join("\n").trimEnd();
}
