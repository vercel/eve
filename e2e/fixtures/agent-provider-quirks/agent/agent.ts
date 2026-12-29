import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";
import {
  createCompactionHarness,
  defineHarness,
  type EveModelMessage,
} from "eve/experimental/harness";

import {
  CROSS_PROVIDER_CASE,
  ERROR_CANCEL_CASE,
  LENGTH_CONTINUATION_CASE,
  MEDIA_COMPACTION_CASE,
  MEDIA_COMPACTION_KEEP_RECENT_TOKENS,
  MEDIA_COMPACTION_THRESHOLD_TOKENS,
  RELAY_TURN_2_MARKER,
  RELAY_TURN_3_MARKER,
  crossProviderSequence,
} from "./lib/cases";
import { getSessionMode, recordCall, setSessionMode, type QuirkCase } from "./lib/telemetry";

const base = e2eAgentConfig();
const startModelId = typeof base.model === "string" ? base.model : "openai/gpt-6.1-sol";
const relayModels = crossProviderSequence(startModelId);

function detectModeFromText(text: string): QuirkCase | undefined {
  if (text.includes(CROSS_PROVIDER_CASE)) return "cross-provider";
  if (text.includes(LENGTH_CONTINUATION_CASE)) return "length-continuation";
  if (text.includes(ERROR_CANCEL_CASE)) return "error-cancel";
  if (text.includes(MEDIA_COMPACTION_CASE)) return "media-compaction";
  return undefined;
}

function detectModeFromMessages(messages: readonly EveModelMessage[]): QuirkCase | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
            .join(" ");
    const mode = detectModeFromText(text);
    if (mode !== undefined) return mode;
  }
  return undefined;
}

function resolveMode(
  sessionId: string,
  input?: string,
  messages?: readonly EveModelMessage[],
): QuirkCase | undefined {
  const existing = getSessionMode(sessionId);
  if (existing !== undefined) return existing;
  const detected =
    (input !== undefined ? detectModeFromText(input) : undefined) ??
    (messages !== undefined ? detectModeFromMessages(messages) : undefined);
  if (detected !== undefined) setSessionMode(sessionId, detected);
  return detected;
}

const mediaCompaction = createCompactionHarness({
  thresholdTokens: MEDIA_COMPACTION_THRESHOLD_TOKENS,
  keepRecentTokens: MEDIA_COMPACTION_KEEP_RECENT_TOKENS,
}).layers[0]!.compact!;

const providerQuirksHarness = defineHarness({
  model: async (ctx, below) => {
    const mode = resolveMode(ctx.session.id, ctx.input, await ctx.getHistory());
    if (ctx.purpose === "turn" && mode === "cross-provider") {
      if (ctx.input.includes(RELAY_TURN_2_MARKER)) {
        return { model: relayModels[1], reasoning: "medium" };
      }
      if (ctx.input.includes(RELAY_TURN_3_MARKER)) {
        return { model: relayModels[2], reasoning: "medium" };
      }
    }
    return await below();
  },
  request: async (ctx, below) => {
    const req = await below();
    const mode = resolveMode(ctx.session.id, ctx.input, await ctx.getHistory());
    if (ctx.purpose === "turn" && mode === "length-continuation") {
      return {
        ...req,
        reasoning: "none",
        maxOutputTokens: ctx.step === 0 ? 80 : 4_096,
      };
    }
    return req;
  },
  call: async (ctx, below) => {
    resolveMode(ctx.sessionId, undefined, ctx.request.messages);
    recordCall(ctx.sessionId, {
      step: ctx.step,
      purpose: ctx.purpose,
      modelId: ctx.model.id,
      contextWindowTokens: ctx.model.contextWindowTokens,
      maxOutputTokens: ctx.model.maxOutputTokens,
      estimatedInputTokens: await ctx.getEstimatedInputTokens(),
    });
    return await below();
  },
  compact: async (ctx, below) => {
    const mode = resolveMode(ctx.session.id, ctx.input, await ctx.getHistory());
    if (mode === "media-compaction") {
      return await mediaCompaction(ctx, below);
    }
    return await below();
  },
});

export default defineAgent({
  ...base,
  defaultTools: false,
  reasoning: "medium",
  experimental: {
    ...base.experimental,
    harness: providerQuirksHarness,
  },
});
