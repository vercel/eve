export interface ViewportSlice {
  readonly rows: readonly string[];
  readonly startLine: number;
  readonly hiddenBelow: number;
}

export class ViewportScroll {
  #anchorTop?: number;
  #lastMaxScroll = 0;

  get anchorTop(): number | undefined {
    return this.#anchorTop;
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
    };
  }
}
