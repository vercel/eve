const ESC = "\x1b";
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const CLEAR_TO_END = `${ESC}[0J`;
const CLEAR_LINE = `${ESC}[K`;
const CLEAR_SCREEN = `${ESC}[2J`;
const CLEAR_SCROLLBACK = `${ESC}[3J`;
const CURSOR_HOME = `${ESC}[H`;
const SYNC_START = `${ESC}[?2026h`;
const SYNC_END = `${ESC}[?2026l`;
const BRACKETED_PASTE_ON = `${ESC}[?2004h`;
const BRACKETED_PASTE_OFF = `${ESC}[?2004l`;

interface LiveRegionOutput {
  write(chunk: string): boolean;
}

interface LiveRegionOptions {
  synchronized?: boolean;
}

export class LiveRegion {
  readonly #write: (chunk: string) => boolean;
  readonly #synchronized: boolean;
  #liveRowCount = 0;
  #lastLiveRows: readonly string[] = [];

  constructor(output: LiveRegionOutput, options?: LiveRegionOptions) {
    this.#write = output.write.bind(output);
    this.#synchronized = options?.synchronized ?? true;
  }

  hideCursor(): void {
    this.#write(HIDE_CURSOR);
  }

  showCursor(): void {
    this.#write(SHOW_CURSOR);
  }

  emitBracketedPaste(enabled: boolean): void {
    this.#write(enabled ? BRACKETED_PASTE_ON : BRACKETED_PASTE_OFF);
  }

  newline(): void {
    this.#write("\n");
  }

  update(liveRows: readonly string[]): void {
    this.#paint([], liveRows);
  }

  flush(committedRows: readonly string[], liveRows: readonly string[]): void {
    this.#paint(committedRows, liveRows);
  }

  clear(): void {
    if (this.#liveRowCount === 0) {
      this.#write("\r");
      this.#write(CLEAR_TO_END);
      this.#lastLiveRows = [];
      return;
    }
    this.#write(`${this.#moveToTop()}${CLEAR_TO_END}`);
    this.#liveRowCount = 0;
    this.#lastLiveRows = [];
  }

  release(): void {
    this.#write(this.#moveToTop());
    this.#liveRowCount = 0;
    this.#lastLiveRows = [];
  }

  clearAll(): void {
    this.#write(`${CLEAR_SCROLLBACK}${CLEAR_SCREEN}${CURSOR_HOME}`);
    this.#liveRowCount = 0;
    this.#lastLiveRows = [];
  }

  reset(): void {
    this.#liveRowCount = 0;
    this.#lastLiveRows = [];
  }

  invalidate(): void {
    this.#lastLiveRows = [];
  }

  #paint(committedRows: readonly string[], liveRows: readonly string[]): void {
    if (committedRows.length === 0 && sameRows(this.#lastLiveRows, liveRows)) {
      return;
    }

    if (
      committedRows.length === 0 &&
      liveRows.length > 0 &&
      liveRows.length === this.#lastLiveRows.length
    ) {
      const diff = diffRowsInPlace(this.#lastLiveRows, liveRows);
      this.#write(this.#synchronized ? `${SYNC_START}${diff}${SYNC_END}` : diff);
      this.#lastLiveRows = [...liveRows];
      return;
    }

    const body =
      this.#moveToTop() +
      CLEAR_TO_END +
      committedRows.map((row) => `${row}\n`).join("") +
      liveRows.join("\n");

    this.#write(this.#synchronized ? `${SYNC_START}${body}${SYNC_END}` : body);
    this.#liveRowCount = liveRows.length;
    this.#lastLiveRows = [...liveRows];
  }

  #moveToTop(): string {
    if (this.#liveRowCount <= 1) {
      return "\r";
    }
    return `${ESC}[${this.#liveRowCount - 1}F`;
  }
}

function sameRows(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffRowsInPlace(previous: readonly string[], next: readonly string[]): string {
  const lastIndex = next.length - 1;
  let cursor = lastIndex;
  let out = "";
  for (let i = 0; i < next.length; i += 1) {
    if (previous[i] === next[i]) continue;
    const delta = i - cursor;
    if (delta < 0) out += `${ESC}[${-delta}F`;
    else if (delta > 0) out += `${ESC}[${delta}E`;
    else out += "\r";
    out += `${CLEAR_LINE}${next[i]}`;
    cursor = i;
  }
  if (cursor < lastIndex) {
    out += `${ESC}[${lastIndex - cursor}E`;
  }
  return out;
}
