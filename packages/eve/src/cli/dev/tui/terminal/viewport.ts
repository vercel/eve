export interface ViewportSlice {
  readonly rows: readonly string[];
  readonly hiddenBelow: number;
  readonly maxScroll: number;
}

export class ViewportScroll {
  #offsetFromBottom = 0;

  get offsetFromBottom(): number {
    return this.#offsetFromBottom;
  }

  get isPinned(): boolean {
    return this.#offsetFromBottom === 0;
  }

  setOffset(offset: number): void {
    this.#offsetFromBottom = Math.max(0, offset);
  }

  scrollUp(lines: number, maxScroll: number): boolean {
    const next = Math.min(Math.max(0, maxScroll), this.#offsetFromBottom + Math.max(0, lines));
    if (next === this.#offsetFromBottom) return false;
    this.#offsetFromBottom = next;
    return true;
  }

  scrollDown(lines: number): boolean {
    const next = Math.max(0, this.#offsetFromBottom - Math.max(0, lines));
    if (next === this.#offsetFromBottom) return false;
    this.#offsetFromBottom = next;
    return true;
  }

  scrollToBottom(): boolean {
    if (this.#offsetFromBottom === 0) return false;
    this.#offsetFromBottom = 0;
    return true;
  }

  slice(contentRows: readonly string[], viewportHeight: number): ViewportSlice {
    const height = Math.max(0, viewportHeight);
    const maxScroll = Math.max(0, contentRows.length - height);
    if (this.#offsetFromBottom > maxScroll) this.#offsetFromBottom = maxScroll;
    const end = contentRows.length - this.#offsetFromBottom;
    const start = Math.max(0, end - height);
    return {
      rows: contentRows.slice(start, end),
      hiddenBelow: contentRows.length - end,
      maxScroll,
    };
  }
}
