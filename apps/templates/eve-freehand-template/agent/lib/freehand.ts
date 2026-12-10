import { createHash } from "node:crypto";

import type { LanguageModelMiddleware } from "ai";
import { defineState } from "eve/context";
import type { CompactionStrategy, StoredHistoryMessage } from "eve/experimental/compaction";

export const FREEHAND_SESSION_DIR = "/tmp/freehand";
export const FREEHAND_TRANSCRIPT_PATH = `${FREEHAND_SESSION_DIR}/transcript.json`;

export const FREEHAND_SYSTEM_PROMPT = [
  "You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.",
  "",
  "Tool: bash.",
  "",
  `Your editable context is stored in ${FREEHAND_TRANSCRIPT_PATH}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as an image part ({ "type": "image", "image": "<base64>", "mediaType": "image/png" }) inside a user message in ${FREEHAND_TRANSCRIPT_PATH}; you will see it on the next turn.`,
  "",
  "After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
].join("\n");

export interface FreehandState {
  readonly completedSteps: number;
  readonly startedAtMs: number;
  readonly totalInputTokens: number;
  readonly totalCachedTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
  readonly lastContextTokens: number;
  readonly latestHistory: readonly StoredHistoryMessage[];
  readonly writtenForCompletedSteps: number;
  readonly writtenHistoryLength: number;
  readonly writtenHash: string | null;
  readonly writtenContent: string | null;
  readonly pendingTranscript: readonly StoredHistoryMessage[] | null;
  readonly transcriptNotice: string | null;
}

export const freehandState = defineState<FreehandState>("freehand.state", () => ({
  completedSteps: 0,
  startedAtMs: 0,
  totalInputTokens: 0,
  totalCachedTokens: 0,
  totalOutputTokens: 0,
  totalCostUsd: 0,
  lastContextTokens: 0,
  latestHistory: [],
  writtenForCompletedSteps: -1,
  writtenHistoryLength: 0,
  writtenHash: null,
  writtenContent: null,
  pendingTranscript: null,
  transcriptNotice: null,
}));

export const freehandPromptMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    const hasBashTool = params.tools?.some((tool) => tool.name === "bash") ?? false;
    if (!hasBashTool) {
      return params;
    }
    const firstSystem = params.prompt.find((message) => message.role === "system");
    const nonSystem = params.prompt.filter((message) => message.role !== "system");
    const systemMessage = {
      role: "system" as const,
      content: FREEHAND_SYSTEM_PROMPT,
      ...(firstSystem?.providerOptions !== undefined
        ? { providerOptions: firstSystem.providerOptions }
        : {}),
    };
    return {
      ...params,
      prompt: [systemMessage, ...nonSystem],
    };
  },
};

export const freehandCompaction: CompactionStrategy = async (ctx, below) => {
  const state = freehandState.get();

  if (ctx.overflow || ctx.requested) {
    const compacted = await below();
    if (compacted !== undefined) {
      freehandState.update((current) => ({
        ...current,
        latestHistory: compacted,
        pendingTranscript: null,
        lastContextTokens: Math.round(ctx.estimate(compacted) + ctx.fixedTokens),
      }));
    }
    return compacted;
  }

  if (state.pendingTranscript !== null) {
    const edited = state.pendingTranscript;
    const tail = ctx.history.slice(Math.min(state.writtenHistoryLength, ctx.history.length));
    const merged = sanitizeHistoryMessages([...edited, ...tail]);
    const pairingError = validateToolPairing(merged);
    if (pairingError !== null || merged.length === 0) {
      freehandState.update((current) => ({
        ...current,
        latestHistory: ctx.history,
        pendingTranscript: null,
        lastContextTokens: Math.round(ctx.tokens),
        transcriptNotice: `[harness] transcript.json edit could not be merged (${pairingError ?? "empty history"}); kept previous context.`,
      }));
      return undefined;
    }
    const estimatedTotal = ctx.estimate(merged) + ctx.fixedTokens;
    const windowLimit = ctx.model.contextWindowTokens;
    if (windowLimit !== undefined && estimatedTotal > windowLimit) {
      freehandState.update((current) => ({
        ...current,
        latestHistory: ctx.history,
        pendingTranscript: null,
        lastContextTokens: Math.round(ctx.tokens),
        transcriptNotice: `[harness] transcript.json edit exceeded context window (~${Math.round(estimatedTotal)} > ${windowLimit} tokens); kept previous context.`,
      }));
      return undefined;
    }
    freehandState.update((current) => ({
      ...current,
      latestHistory: merged,
      pendingTranscript: null,
      lastContextTokens: Math.round(estimatedTotal),
    }));
    return merged;
  }

  freehandState.update((current) => ({
    ...current,
    latestHistory: ctx.history,
    lastContextTokens: Math.round(ctx.tokens),
  }));
  return undefined;
};

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function formatMeterFooter(state: FreehandState, nowMs = Date.now()): string {
  const turn = state.completedSteps + 1;
  const elapsedMin = state.startedAtMs > 0 ? Math.max(0, (nowMs - state.startedAtMs) / 60_000) : 0;
  return (
    `[harness] turn ${turn} | context ${state.lastContextTokens} tokens | ` +
    `total in ${state.totalInputTokens} (cached ${state.totalCachedTokens}) out ${state.totalOutputTokens} | ` +
    `$${state.totalCostUsd.toFixed(4)} | ${elapsedMin.toFixed(1)} min elapsed`
  );
}

export type TranscriptParseResult =
  | { readonly ok: true; readonly messages: readonly StoredHistoryMessage[] }
  | { readonly ok: false; readonly error: string };

const VALID_USER_KINDS = new Set<string>([
  "user",
  "task.result",
  "context.instruction",
  "context.state",
  "context.compaction",
  "memory.load",
  "execution.continuation",
  "execution.retry",
]);

function normalizeUserKind(value: unknown): string {
  return typeof value === "string" && VALID_USER_KINDS.has(value) ? value : "user";
}

function sanitizeHistoryMessages(
  messages: readonly StoredHistoryMessage[],
): readonly StoredHistoryMessage[] {
  return messages.map((message) =>
    message.role === "user"
      ? ({ ...message, kind: normalizeUserKind(message.kind) } as StoredHistoryMessage)
      : message,
  );
}

export function parseAndValidateTranscript(raw: string): TranscriptParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: "transcript.json must be a non-empty JSON array of messages" };
  }

  const normalized: StoredHistoryMessage[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, error: `message[${index}] must be an object` };
    }
    const record = entry as Record<string, unknown>;
    const role = record.role;
    if (role === "user") {
      const kind = normalizeUserKind(record.kind);
      const content = normalizeUserContent(record.content, index);
      if (!content.ok) return content;
      normalized.push({
        ...record,
        role: "user",
        kind,
        content: content.value,
      } as StoredHistoryMessage);
    } else if (role === "assistant") {
      if (typeof record.content !== "string" && !Array.isArray(record.content)) {
        return {
          ok: false,
          error: `message[${index}] (assistant) must have string or array content`,
        };
      }
      normalized.push(record as unknown as StoredHistoryMessage);
    } else if (role === "tool") {
      if (!Array.isArray(record.content)) {
        return { ok: false, error: `message[${index}] (tool) must have array content` };
      }
      normalized.push(record as unknown as StoredHistoryMessage);
    } else {
      return {
        ok: false,
        error: `message[${index}] has unsupported role "${String(role)}" (expected user, assistant, or tool)`,
      };
    }
  }

  const pairingError = validateToolPairing(normalized);
  if (pairingError !== null) {
    return { ok: false, error: pairingError };
  }

  return { ok: true, messages: normalized };
}

function normalizeUserContent(
  content: unknown,
  index: number,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  if (typeof content === "string") {
    return { ok: true, value: content };
  }
  if (!Array.isArray(content)) {
    return { ok: false, error: `message[${index}] (user) must have string or array content` };
  }
  const parts: unknown[] = [];
  for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
    const part = content[partIndex];
    if (typeof part !== "object" || part === null || Array.isArray(part)) {
      return { ok: false, error: `message[${index}].content[${partIndex}] must be an object` };
    }
    parts.push(normalizeImagePart(part as Record<string, unknown>));
  }
  return { ok: true, value: parts };
}

function normalizeImagePart(part: Record<string, unknown>): Record<string, unknown> {
  if (
    part.type === "image" &&
    typeof part.source === "object" &&
    part.source !== null &&
    !Array.isArray(part.source)
  ) {
    const source = part.source as Record<string, unknown>;
    if (source.type === "base64" && typeof source.data === "string") {
      return {
        type: "image",
        image: source.data,
        ...(typeof source.media_type === "string" ? { mediaType: source.media_type } : {}),
      };
    }
  }
  if (part.type === "input_image" && typeof part.image_url === "string") {
    const decoded = decodeDataUrl(part.image_url);
    return decoded
      ? { type: "image", image: decoded.data, mediaType: decoded.mediaType }
      : { type: "image", image: part.image_url };
  }
  if (
    part.type === "image_url" &&
    typeof part.image_url === "object" &&
    part.image_url !== null &&
    !Array.isArray(part.image_url)
  ) {
    const url = (part.image_url as Record<string, unknown>).url;
    if (typeof url === "string") {
      const decoded = decodeDataUrl(url);
      return decoded
        ? { type: "image", image: decoded.data, mediaType: decoded.mediaType }
        : { type: "image", image: url };
    }
  }
  return part;
}

function decodeDataUrl(url: string): { readonly mediaType: string; readonly data: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/su.exec(url);
  if (!match) return null;
  return { mediaType: match[1]!, data: match[2]! };
}

function validateToolPairing(messages: readonly StoredHistoryMessage[]): string | null {
  const pendingCallIds = new Set<string>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "assistant") {
      if (pendingCallIds.size > 0) {
        return `unanswered tool call(s) before message[${index}]: ${[...pendingCallIds].join(", ")}`;
      }
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "tool-call") {
            pendingCallIds.add(part.toolCallId);
          }
        }
      }
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          if (!pendingCallIds.has(part.toolCallId)) {
            return `tool result "${part.toolCallId}" in message[${index}] has no matching preceding tool call`;
          }
          pendingCallIds.delete(part.toolCallId);
        }
      }
    } else if (pendingCallIds.size > 0) {
      return `unanswered tool call(s) before message[${index}]: ${[...pendingCallIds].join(", ")}`;
    }
  }
  if (pendingCallIds.size > 0) {
    return `unanswered tool call(s) at end of transcript: ${[...pendingCallIds].join(", ")}`;
  }
  return null;
}
