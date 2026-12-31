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

type QuirkCase = "cross-provider" | "length-continuation" | "error-cancel" | "media-compaction";

const sessionModes = new Map<string, QuirkCase>();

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
  const existing = sessionModes.get(sessionId);
  if (existing !== undefined) return existing;
  const detected =
    (input !== undefined ? detectModeFromText(input) : undefined) ??
    (messages !== undefined ? detectModeFromMessages(messages) : undefined);
  if (detected !== undefined) {
    if (sessionModes.size >= 100) {
      const oldest = sessionModes.keys().next().value;
      if (oldest !== undefined) sessionModes.delete(oldest);
    }
    sessionModes.set(sessionId, detected);
  }
  return detected;
}

const mediaCompaction = createCompactionHarness({
  thresholdTokens: MEDIA_COMPACTION_THRESHOLD_TOKENS,
  keepRecentTokens: MEDIA_COMPACTION_KEEP_RECENT_TOKENS,
}).layers[0]!.compact!;

const startModelId =
  process.env.EVE_E2E_MODEL !== undefined && process.env.EVE_E2E_MODEL !== "mock"
    ? process.env.EVE_E2E_MODEL
    : "openai/gpt-6.1-sol";
const relayModels = crossProviderSequence(startModelId);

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
        maxOutputTokens: ctx.step === 0 ? 220 : 4_096,
      };
    }
    return req;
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
  ...e2eAgentConfig({ harness: providerQuirksHarness }),
  defaultTools: false,
  reasoning: "medium",
});
