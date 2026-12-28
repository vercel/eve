import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";
import {
  createCompactionHarness,
  defineHarness,
  type EveModelMessage,
} from "eve/experimental/harness";

import {
  LIVE_COMPACTION_CASE,
  LIVE_COMPACTION_KEEP_RECENT_TOKENS,
  LIVE_COMPACTION_THRESHOLD_TOKENS,
} from "./lib/packets";
import {
  isLiveCompactionSession,
  markLiveCompactionSession,
  recordCallTelemetry,
  recordCompactTelemetry,
} from "./lib/telemetry";

function messagesIncludeMarker(messages: readonly EveModelMessage[], marker: string): boolean {
  return messages.some((message) => {
    if (message.role !== "user") return false;
    if (typeof message.content === "string") return message.content.includes(marker);
    return message.content.some(
      (part) => part.type === "text" && typeof part.text === "string" && part.text.includes(marker),
    );
  });
}

const lowThresholdCompact = createCompactionHarness({
  thresholdTokens: LIVE_COMPACTION_THRESHOLD_TOKENS,
  keepRecentTokens: LIVE_COMPACTION_KEEP_RECENT_TOKENS,
}).layers[0]!.compact!;

const telemetryAndCompactionHarness = defineHarness({
  call: async (ctx, below) => {
    if (messagesIncludeMarker(ctx.request.messages, LIVE_COMPACTION_CASE)) {
      markLiveCompactionSession(ctx.sessionId);
    }
    recordCallTelemetry(ctx.sessionId, {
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
    if (messagesIncludeMarker(await ctx.getHistory(), LIVE_COMPACTION_CASE)) {
      markLiveCompactionSession(ctx.session.id);
    }
    recordCompactTelemetry(ctx.session.id, {
      modelId: ctx.model.id,
      contextWindowTokens: ctx.model.contextWindowTokens,
      maxOutputTokens: ctx.model.maxOutputTokens,
      tokens: ctx.tokens,
      fixedTokens: ctx.fixedTokens,
      requested: ctx.requested,
      overflow: ctx.overflow,
    });
    if (isLiveCompactionSession(ctx.session.id)) {
      return await lowThresholdCompact(ctx, below);
    }
    return await below();
  },
});

const base = e2eAgentConfig();

/**
 * Live-model compaction and token-estimation calibration fixture.
 * Authors a static gateway model string without overriding `modelContextWindowTokens`
 * so catalog hydration, opaque provider-payload stripping, and live compaction
 * replay are exercised end-to-end against real provider endpoints.
 */
export default defineAgent({
  ...base,
  defaultTools: false,
  reasoning: "medium",
  experimental: {
    ...base.experimental,
    harness: telemetryAndCompactionHarness,
  },
});
