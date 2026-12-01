import { StringDecoder } from "node:string_decoder";

import { count, record } from "../runtime.ts";

/** Retain a suffix so even a credential split across pipe chunks is redacted. */
export class SecretRedactor {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private readonly secrets: string[];
  private readonly keep: number;

  constructor(secret: string) {
    this.secrets = [
      ...new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]),
    ]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    this.keep = Math.max(1, ...this.secrets.map((value) => value.length));
  }

  push(chunk: Buffer): string {
    this.pending += this.decoder.write(chunk);
    return this.drain(false);
  }

  finish(): string {
    this.pending += this.decoder.end();
    return this.drain(true);
  }

  private drain(final: boolean): string {
    let output = "";
    while (this.pending.length > 0) {
      const safe = final ? this.pending.length : Math.max(0, this.pending.length - this.keep + 1);
      if (!safe) break;
      let start = this.pending.length;
      let matched = "";
      for (const secret of this.secrets) {
        const index = this.pending.indexOf(secret);
        if (index >= 0 && index < start) {
          start = index;
          matched = secret;
        }
      }
      if (matched && start < safe) {
        output += this.pending.slice(0, start) + "[REDACTED]";
        this.pending = this.pending.slice(start + matched.length);
      } else {
        output += this.pending.slice(0, safe);
        this.pending = this.pending.slice(safe);
      }
    }
    return output;
  }
}

export interface CliUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/**
 * What pi's `--mode json` events show, fed one line at a time.
 *
 * - `text` is the text of the latest assistant message, verbatim.
 * - `usage` sums the top-level assistant `message_end` events only: pi repeats the same message
 *   (and its usage) in message_start/update, turn_end, and agent_end. Input includes cache reads
 *   and writes, matching the other harnesses. pi reports Gateway cost as 0, so none is recorded.
 * - A model response is a `message_end` that reports tokens, or that has content and did not end
 *   in an error or abort (pi also ends a failed request with an assistant message, carrying
 *   `stopReason: "error"` and no tokens). Each one is a step of `overhead`, with the tools it
 *   called. The first step's input is the prompt before any task history, known only when pi
 *   reported its input and cache reads and writes as numbers: a missing field is unknown, not 0.
 */
export class PiTranscript {
  text?: string;
  usage?: CliUsage;
  reachedModel = false;
  readonly overhead: {
    firstStepInputTokens?: number;
    modelSteps: number;
    toolCalls: Record<string, number>;
  } = { modelSteps: 0, toolCalls: {} };

  push(line: string): void {
    let event: Record<string, unknown> | undefined;
    try {
      event = record(JSON.parse(line));
    } catch {
      return;
    }
    const message = record(event?.message);
    if (message?.role !== "assistant") return;
    const content = Array.isArray(message.content) ? (message.content as unknown[]) : undefined;
    if (content) {
      this.text = content
        .map(record)
        .flatMap((part) =>
          part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
        )
        .join("");
    }
    if (event?.type !== "message_end") return;
    const usage = message.usage as Record<string, unknown> | undefined;
    const turn =
      usage && typeof usage === "object"
        ? {
            inputTokens:
              (count(usage.input) ?? 0) +
              (count(usage.cacheRead) ?? 0) +
              (count(usage.cacheWrite) ?? 0),
            outputTokens: count(usage.output) ?? 0,
            cachedTokens: count(usage.cacheRead) ?? 0,
          }
        : undefined;
    if (turn) {
      this.usage ??= { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
      this.usage.inputTokens += turn.inputTokens;
      this.usage.outputTokens += turn.outputTokens;
      this.usage.cachedTokens += turn.cachedTokens;
    }
    const responded =
      (turn !== undefined && turn.inputTokens + turn.outputTokens > 0) ||
      (message.stopReason !== "error" &&
        message.stopReason !== "aborted" &&
        message.errorMessage === undefined &&
        content !== undefined &&
        content.length > 0);
    if (!responded) return;
    this.reachedModel = true;
    const inputs = [usage?.input, usage?.cacheRead, usage?.cacheWrite].map(count);
    if (this.overhead.modelSteps === 0 && inputs.every((value) => value !== undefined))
      this.overhead.firstStepInputTokens = inputs.reduce<number>((sum, value) => sum + value!, 0);
    this.overhead.modelSteps += 1;
    for (const part of (content ?? []).map(record)) {
      if (part?.type !== "toolCall" || typeof part.name !== "string" || !part.name) continue;
      this.overhead.toolCalls[part.name] = (this.overhead.toolCalls[part.name] ?? 0) + 1;
    }
  }
}
