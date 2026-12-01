const ESC = "\x1b";
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const CLEAR_TO_END = `${ESC}[0J`;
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

const ALT_SCREEN_ON = `${ESC}[?1049h`;
const ALT_SCREEN_OFF = `${ESC}[?1049l`;
const MOUSE_ON = `${ESC}[?1002h${ESC}[?1006h`;
const MOUSE_OFF = `${ESC}[?1006l${ESC}[?1002l`;

export class AltScreen {
  readonly #write: (chunk: string) => boolean;
  #active = false;
  #mouse = false;

  constructor(output: LiveRegionOutput) {
    this.#write = output.write.bind(output);
  }

  get active(): boolean {
    return this.#active;
  }

  enter(options: { cursor?: "hidden" | "visible"; mouse?: boolean } = {}): void {
    if (this.#active) return;
    const mouse = options.mouse ?? true;
    const cursor = options.cursor ?? "hidden";
    this.#write(
      `${ALT_SCREEN_ON}${cursor === "hidden" ? HIDE_CURSOR : SHOW_CURSOR}${mouse ? MOUSE_ON : ""}`,
    );
    this.#mouse = mouse;
    this.#active = true;
  }

  paint(rows: readonly string[], height: number): void {
    if (!this.#active) return;
    const visible = rows.slice(0, Math.max(0, height));
    const body = visible.map((row, index) => `${ESC}[${index + 1}H${row}`).join("");
    this.#write(`${SYNC_START}${CURSOR_HOME}${CLEAR_TO_END}${body}${SYNC_END}`);
  }

  writeRaw(chunk: string): void {
    if (!this.#active) return;
    this.#write(chunk);
  }

  exit(): void {
    if (!this.#active) return;
    this.#write(`${this.#mouse ? MOUSE_OFF : ""}${SHOW_CURSOR}${ALT_SCREEN_OFF}`);
    this.#mouse = false;
    this.#active = false;
  }
}

interface LiveRegionOptions {
  synchronized?: boolean;
}

export class LiveRegion {
  readonly #write: (chunk: string) => boolean;
  readonly #synchronized: boolean;
  #liveRowCount = 0;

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
      return;
    }
    this.#write(`${this.#moveToTop()}${CLEAR_TO_END}`);
    this.#liveRowCount = 0;
  }

  release(): void {
    this.#write(this.#moveToTop());
    this.#liveRowCount = 0;
  }

  clearAll(): void {
    this.#write(`${CLEAR_SCROLLBACK}${CLEAR_SCREEN}${CURSOR_HOME}`);
    this.#liveRowCount = 0;
  }

  reset(): void {
    this.#liveRowCount = 0;
  }

  #paint(committedRows: readonly string[], liveRows: readonly string[]): void {
    const body =
      this.#moveToTop() +
      CLEAR_TO_END +
      committedRows.map((row) => `${row}\n`).join("") +
      liveRows.join("\n");

    this.#write(this.#synchronized ? `${SYNC_START}${body}${SYNC_END}` : body);
    this.#liveRowCount = liveRows.length;
  }

  #moveToTop(): string {
    if (this.#liveRowCount <= 1) {
      return "\r";
    }
    return `${ESC}[${this.#liveRowCount - 1}F`;
  }
}
