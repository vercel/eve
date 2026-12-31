import { StringDecoder } from "node:string_decoder";

import { AltScreen } from "#cli/ui/alt-screen.js";
import { LiveRegion } from "#shared/live-region.js";

import type { TerminalInput, TerminalOutput } from "../contracts.js";
import {
  isIncompleteOsc,
  isIncompletePaste,
  nextKey,
  parseBackgroundColorReply,
  sanitizePastedText,
  stripPasteStart,
  type RgbColor,
  type TerminalKey,
} from "./key-stream.js";

const CARET_BLINK_MS = 500;
const TICK_MS = 90;
const ESC_FLUSH_MS = 30;
const INCOMPLETE_PASTE_FLUSH_MS = 1_000;

export interface KeyConsumerHandle {
  release(): void;
}

export interface TerminalHostCallbacks {
  readonly onPaint: () => void;
  readonly onKey: (key: TerminalKey) => void;
  readonly onBackgroundColor?: (color: RgbColor) => void;
  readonly onProcessExit?: () => void;
}

export class TerminalHost {
  readonly input: TerminalInput;
  readonly output: TerminalOutput;
  readonly live: LiveRegion;
  readonly altScreen: AltScreen;
  readonly #callbacks: TerminalHostCallbacks;

  #interactive = false;
  #everInteractive = false;
  #caretVisible = true;
  #spinnerIndex = 0;
  #caretTimer?: ReturnType<typeof setInterval>;
  #tickTimer?: ReturnType<typeof setInterval>;
  readonly #keyStack: Array<{
    readonly token: symbol;
    readonly consumer: (key: TerminalKey) => void;
  }> = [];
  #keyBuffer = "";
  readonly #inputDecoder = new StringDecoder("utf8");
  #keyFlushTimer?: ReturnType<typeof setTimeout>;
  #onResize?: () => void;
  #terminalBackground?: RgbColor;

  constructor(input: TerminalInput, output: TerminalOutput, callbacks: TerminalHostCallbacks) {
    this.input = input;
    this.output = output;
    this.live = new LiveRegion(output);
    this.altScreen = new AltScreen(output);
    this.#callbacks = callbacks;
  }

  get isInteractive(): boolean {
    return this.#interactive;
  }

  get everInteractive(): boolean {
    return this.#everInteractive;
  }

  get caretVisible(): boolean {
    return this.#caretVisible;
  }

  get spinnerIndex(): number {
    return this.#spinnerIndex;
  }

  get terminalBackground(): RgbColor | undefined {
    return this.#terminalBackground;
  }

  get tickActive(): boolean {
    return this.#tickTimer !== undefined;
  }

  get activeKeyConsumer(): ((key: TerminalKey) => void) | undefined {
    return this.#keyStack.at(-1)?.consumer;
  }

  get keyConsumerDepth(): number {
    return this.#keyStack.length;
  }

  width(): number {
    return Math.max(20, this.output.columns || 80);
  }

  height(): number {
    return Math.max(8, this.output.rows || 24);
  }

  start(onAfterStart?: () => void, options?: { readonly altScreen?: boolean }): boolean {
    if (this.#interactive) return false;
    this.#interactive = true;
    this.#everInteractive = true;
    if (options?.altScreen === true) {
      this.altScreen.enter({ cursor: "hidden", mouse: false });
    } else {
      this.live.reset();
      this.live.hideCursor();
    }
    onAfterStart?.();

    if (this.input.isTTY) {
      this.input.setRawMode?.(true);
      this.input.resume();
      this.live.emitBracketedPaste(true);
    }

    this.#onResize = () => this.#callbacks.onPaint();
    this.output.on("resize", this.#onResize);
    process.on("exit", this.#onProcessExit);
    return true;
  }

  stop(options: {
    readonly frameKept: boolean;
    readonly handingOff: boolean;
    readonly beforeRelease?: () => void;
    readonly afterRelease?: () => void;
  }): void {
    this.clearKeyConsumers();
    this.stopCaretBlink();
    this.clearTicker();
    if (!this.#interactive) return;

    options.beforeRelease?.();
    if (this.altScreen.active) {
      this.altScreen.exit();
    } else if (options.frameKept) {
      this.live.release();
    } else {
      this.live.clear();
      this.live.showCursor();
    }
    options.afterRelease?.();
    if (!options.handingOff && !options.frameKept) this.live.newline();

    if (this.input.isTTY) {
      this.live.emitBracketedPaste(false);
      this.input.setRawMode?.(false);
      this.input.pause();
    }

    if (this.#onResize !== undefined) {
      this.output.off("resize", this.#onResize);
      this.#onResize = undefined;
    }
    process.off("exit", this.#onProcessExit);
    this.#interactive = false;
  }

  pushKeyConsumer(consumer: (key: TerminalKey) => void): KeyConsumerHandle {
    const token = Symbol("key-consumer");
    this.#keyStack.push({ token, consumer });
    this.attachInput();
    return {
      release: () => this.#popKeyConsumer(token),
    };
  }

  #popKeyConsumer(token: symbol): void {
    const index = this.#keyStack.findIndex((entry) => entry.token === token);
    if (index === -1) return;
    this.#keyStack.splice(index, 1);
    if (this.#keyStack.length === 0) {
      this.input.off("data", this.#feedRaw);
      this.clearKeyFlush();
    }
  }

  attachInput(): void {
    this.input.off("data", this.#feedRaw);
    this.input.on("data", this.#feedRaw);
    if (this.#keyBuffer.length > 0) {
      queueMicrotask(() => {
        if (this.activeKeyConsumer !== undefined && this.#keyBuffer.length > 0) {
          this.#drainKeys();
          this.#armKeyFlush();
        }
      });
    }
  }

  clearKeyConsumers(): void {
    this.#keyStack.length = 0;
    this.input.off("data", this.#feedRaw);
    this.clearKeyFlush();
  }

  clearKeyFlush(): void {
    if (this.#keyFlushTimer !== undefined) {
      clearTimeout(this.#keyFlushTimer);
      this.#keyFlushTimer = undefined;
    }
  }

  dispatchSyntheticKey(key: TerminalKey): void {
    this.activeKeyConsumer?.(key);
  }

  startCaretBlink(): void {
    this.stopCaretBlink();
    this.showCaret();
    this.#caretTimer = setInterval(() => {
      this.#caretVisible = !this.#caretVisible;
      this.#callbacks.onPaint();
    }, CARET_BLINK_MS);
    this.#caretTimer.unref?.();
  }

  stopCaretBlink(): void {
    if (this.#caretTimer !== undefined) {
      clearInterval(this.#caretTimer);
      this.#caretTimer = undefined;
    }
    this.#caretVisible = true;
  }

  showCaret(): void {
    this.#caretVisible = true;
  }

  startTicker(): void {
    this.clearTicker();
    this.#tickTimer = setInterval(() => {
      this.#spinnerIndex += 1;
      this.#callbacks.onPaint();
    }, TICK_MS);
    this.#tickTimer.unref?.();
  }

  clearTicker(): void {
    if (this.#tickTimer !== undefined) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = undefined;
    }
  }

  readonly #onProcessExit = () => {
    if (!this.#interactive) return;
    this.#callbacks.onProcessExit?.();
    this.altScreen.exit();
    if (this.input.isTTY) {
      this.live.emitBracketedPaste(false);
      this.input.setRawMode?.(false);
    }
    this.live.showCursor();
  };

  readonly #feedRaw = (chunk: Buffer) => {
    this.clearKeyFlush();
    this.#keyBuffer += this.#inputDecoder.write(chunk);
    this.#drainKeys();
    this.#armKeyFlush();
  };

  #armKeyFlush(): void {
    if (this.#keyBuffer === "\x1b") {
      this.#keyFlushTimer = setTimeout(() => {
        if (this.#keyBuffer !== "\x1b") return;
        this.#keyBuffer = "";
        this.#dispatchKey({ type: "escape" });
      }, ESC_FLUSH_MS);
      this.#keyFlushTimer.unref?.();
      return;
    }
    if (isIncompletePaste(this.#keyBuffer)) {
      const stuck = this.#keyBuffer;
      this.#keyFlushTimer = setTimeout(() => {
        if (this.#keyBuffer !== stuck) return;
        const value = sanitizePastedText(stripPasteStart(stuck));
        this.#keyBuffer = "";
        if (value.length > 0) {
          this.#dispatchKey({ type: "text", value, framing: "bracketed-paste" });
        }
      }, INCOMPLETE_PASTE_FLUSH_MS);
      this.#keyFlushTimer.unref?.();
      return;
    }
    if (isIncompleteOsc(this.#keyBuffer)) {
      const stuck = this.#keyBuffer;
      this.#keyFlushTimer = setTimeout(() => {
        if (this.#keyBuffer !== stuck) return;
        this.#keyBuffer = "";
      }, INCOMPLETE_PASTE_FLUSH_MS);
      this.#keyFlushTimer.unref?.();
    }
  }

  #dispatchKey(key: TerminalKey): void {
    this.#callbacks.onKey(key);
    this.activeKeyConsumer?.(key);
  }

  #drainKeys(): void {
    while (this.#keyBuffer.length > 0) {
      const token = nextKey(this.#keyBuffer);
      if (token.incomplete) return;
      this.#keyBuffer = this.#keyBuffer.slice(token.consumed);
      if (token.key === undefined || token.key.type === "ignore") continue;
      if (token.key.type === "osc") {
        const background = parseBackgroundColorReply(token.key.value);
        if (background !== undefined) {
          this.#terminalBackground = background;
          this.#callbacks.onBackgroundColor?.(background);
        }
        continue;
      }
      this.#dispatchKey(token.key);
    }
  }
}
