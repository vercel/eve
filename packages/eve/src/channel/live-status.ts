import { reasoningStatus } from "#channel/reasoning-status.js";

export const THINKING_STATUS = "Thinking...";
export const WRITING_STATUS = "Writing a reply...";
export const STATUS_HOLD_MS = 3_000;
export const WRITING_REPLY_MIN_CHARS = 280;

export function heldWithin(
  atMs: number | null | undefined,
  now: number,
  holdMs: number = STATUS_HOLD_MS,
): boolean {
  return atMs != null && now - atMs >= 0 && now - atMs < holdMs;
}

export interface LiveDeltaResult {
  readonly kind: string;
  readonly status?: string;
  readonly startedReply: boolean;
}

export interface LiveStatusShownCheck {
  readonly alreadyShown?: (status: string) => boolean;
}

export class LiveTurnStatus {
  readonly #maxLength: number;
  readonly #now: () => number;
  #runId: string | undefined;
  #reasoning = "";
  #reasoningShownAtMs: number | null = null;
  #replyChars = 0;
  readonly #partKinds = new Map<string, string>();

  constructor(options: { readonly maxLength: number; readonly now?: () => number }) {
    this.#maxLength = options.maxLength;
    this.#now = options.now ?? Date.now;
  }

  get runId(): string | undefined {
    return this.#runId;
  }

  get replyChars(): number {
    return this.#replyChars;
  }

  reset(): void {
    this.#runId = undefined;
    this.#reasoning = "";
    this.#reasoningShownAtMs = null;
    this.#replyChars = 0;
    this.#partKinds.clear();
  }

  enter(runId: string): void {
    if (this.#runId === runId) return;
    this.reset();
    this.#runId = runId;
  }

  delta(
    event: { readonly partId: string; readonly kind?: string; readonly delta: string },
    runId: string | undefined,
    options?: LiveStatusShownCheck,
  ): LiveDeltaResult | undefined {
    let kind: string | undefined;
    if (runId !== undefined && event.kind !== undefined) {
      this.enter(runId);
      this.#partKinds.set(event.partId, event.kind);
      kind = event.kind;
    } else if (this.#runId !== undefined) {
      kind = this.#partKinds.get(event.partId);
    }
    if (kind === undefined) return undefined;

    if (kind === "reasoning") {
      if (this.#reasoning === "") this.#reasoningShownAtMs = null;
      this.#reasoning += event.delta;
      return { kind, startedReply: false, status: this.#reasoningText(false, options) };
    }
    if (kind !== "text") return { kind, startedReply: false };
    const before = this.#replyChars;
    this.#replyChars += event.delta.length;
    const crossed = before < WRITING_REPLY_MIN_CHARS && this.#replyChars >= WRITING_REPLY_MIN_CHARS;
    return {
      kind,
      startedReply: before === 0 && this.#replyChars > 0,
      status: crossed ? WRITING_STATUS : undefined,
    };
  }

  reasoningCompleted(
    runId: string | undefined,
    value: unknown,
    options?: LiveStatusShownCheck,
  ): string | undefined {
    if (runId === undefined || this.#runId !== runId || typeof value !== "string") return undefined;
    this.#reasoning = value;
    const status = this.#reasoningText(true, options);
    this.#reasoning = "";
    return status;
  }

  #reasoningText(complete: boolean, options?: LiveStatusShownCheck): string | undefined {
    const piece = reasoningStatus(this.#reasoning, { complete, maxLength: this.#maxLength });
    if (piece === undefined) return undefined;
    if (options?.alreadyShown?.(piece)) return undefined;
    const now = this.#now();
    if (heldWithin(this.#reasoningShownAtMs, now)) return undefined;
    this.#reasoningShownAtMs = now;
    return piece;
  }
}
