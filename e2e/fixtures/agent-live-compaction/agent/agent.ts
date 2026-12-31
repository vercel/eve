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

const liveCompactionSessions = new Set<string>();

function messagesIncludeMarker(messages: readonly EveModelMessage[], marker: string): boolean {
  return messages.some((message) => {
    if (message.role !== "user") return false;
    if (typeof message.content === "string") return message.content.includes(marker);
    return message.content.some(
      (part) => part.type === "text" && typeof part.text === "string" && part.text.includes(marker),
    );
  });
}

function markLiveCompactionSession(sessionId: string): void {
  if (liveCompactionSessions.size >= 100) {
    const oldest = liveCompactionSessions.values().next().value;
    if (oldest !== undefined) liveCompactionSessions.delete(oldest);
  }
  liveCompactionSessions.add(sessionId);
}

const lowThresholdCompact = createCompactionHarness({
  thresholdTokens: LIVE_COMPACTION_THRESHOLD_TOKENS,
  keepRecentTokens: LIVE_COMPACTION_KEEP_RECENT_TOKENS,
}).layers[0]!.compact!;

const liveCompactionHarness = defineHarness({
  compact: async (ctx, below) => {
    if (messagesIncludeMarker(await ctx.getHistory(), LIVE_COMPACTION_CASE)) {
      markLiveCompactionSession(ctx.session.id);
    }
    if (liveCompactionSessions.has(ctx.session.id)) {
      return await lowThresholdCompact(ctx, below);
    }
    return await below();
  },
});

/**
 * Live-model compaction and token-estimation calibration fixture.
 * Authors a static gateway model string without overriding `modelContextWindowTokens`
 * so catalog hydration, opaque provider-payload stripping, and live compaction
 * replay are exercised end-to-end against real provider endpoints.
 */
export default defineAgent({
  ...e2eAgentConfig({ harness: liveCompactionHarness }),
  defaultTools: false,
  reasoning: "medium",
});
