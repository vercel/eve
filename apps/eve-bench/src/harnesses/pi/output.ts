import { StringDecoder } from "node:string_decoder";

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
 * Token usage of one pi JSON event. Only a top-level assistant `message_end` counts: pi repeats
 * the same message (and its usage) in message_start/update, turn_end, and agent_end. Input
 * includes cache reads and writes, matching the other harnesses. Gateway cost is reported as 0
 * by pi, so it is not recorded.
 */
export function assistantUsage(line: string): CliUsage | undefined {
  let event: { type?: unknown; message?: { role?: unknown; usage?: Record<string, unknown> } };
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (event?.type !== "message_end" || event.message?.role !== "assistant") return undefined;
  const usage = event.message.usage;
  if (!usage || typeof usage !== "object") return undefined;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  const cached = count(usage.cacheRead) + count(usage.cacheWrite);
  return {
    inputTokens: count(usage.input) + cached,
    outputTokens: count(usage.output),
    cachedTokens: count(usage.cacheRead),
  };
}

/**
 * Whether one pi JSON event shows a model response: a top-level assistant `message_end` that
 * reports tokens, or that has content and did not end in an error or abort (pi also ends a failed
 * request with an assistant message, carrying `stopReason: "error"` and no tokens).
 */
export function modelResponded(line: string): boolean {
  const turn = assistantUsage(line);
  if (turn && turn.inputTokens + turn.outputTokens > 0) return true;
  let event: {
    type?: unknown;
    message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown; content?: unknown };
  };
  try {
    event = JSON.parse(line);
  } catch {
    return false;
  }
  const message = event?.message;
  return (
    event?.type === "message_end" &&
    message?.role === "assistant" &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted" &&
    message.errorMessage === undefined &&
    Array.isArray(message.content) &&
    message.content.length > 0
  );
}

/**
 * One model step from a pi JSON event: a response `modelResponded` accepts, and the tools it
 * called. Its input tokens (uncached input plus cache reads and writes, as `assistantUsage` counts
 * them) are present only when pi reported all three as numbers: a missing field is unknown, not 0.
 */
export function assistantStep(line: string): { inputTokens?: number; tools: string[] } | undefined {
  if (!modelResponded(line)) return undefined;
  const message = (
    JSON.parse(line) as { message: { content?: unknown; usage?: Record<string, unknown> } }
  ).message;
  const counts = [message.usage?.input, message.usage?.cacheRead, message.usage?.cacheWrite];
  const known = counts.every(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  const tools = (Array.isArray(message.content) ? message.content : [])
    .filter(
      (part): part is { type: "toolCall"; name: string } =>
        !!part &&
        typeof part === "object" &&
        part.type === "toolCall" &&
        typeof part.name === "string" &&
        part.name.length > 0,
    )
    .map((part) => part.name);
  const result: { inputTokens?: number; tools: string[] } = { tools };
  if (known) {
    result.inputTokens = counts.reduce((total, value) => total + value, 0);
  }
  return result;
}

export interface CliOverhead {
  firstStepInputTokens?: number;
  modelSteps: number;
  toolCalls: Record<string, number>;
}

/** Adds one step to the run's overhead; the first step's input is the prompt before any task history. */
export function addStep(
  overhead: CliOverhead,
  step: { inputTokens?: number; tools: readonly string[] },
): CliOverhead {
  const toolCalls = new Map(Object.entries(overhead.toolCalls));
  for (const tool of step.tools) toolCalls.set(tool, (toolCalls.get(tool) ?? 0) + 1);
  const first = overhead.modelSteps === 0 ? step.inputTokens : overhead.firstStepInputTokens;
  const next: CliOverhead = {
    modelSteps: overhead.modelSteps + 1,
    toolCalls: Object.fromEntries(toolCalls),
  };
  if (first !== undefined) next.firstStepInputTokens = first;
  return next;
}

/** Returns the text from pi's final assistant message without transforming it. */
export function finalAssistantText(output: string): string | undefined {
  let answer: string | undefined;
  for (const line of output.split("\n")) {
    try {
      const event = JSON.parse(line) as { message?: unknown };
      const message = event.message;
      if (!message || typeof message !== "object") continue;
      const candidate = message as { role?: unknown; content?: unknown };
      if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) continue;
      const text = candidate.content
        .filter(
          (part): part is { type: "text"; text: string } =>
            !!part &&
            typeof part === "object" &&
            (part as { type?: unknown }).type === "text" &&
            typeof (part as { text?: unknown }).text === "string",
        )
        .map((part) => part.text)
        .join("");
      answer = text;
    } catch {
      // JSON mode may include non-event diagnostics.
    }
  }
  return answer;
}
