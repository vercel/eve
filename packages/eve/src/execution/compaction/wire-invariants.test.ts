import "#hosts/register-eve-host.js";

import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import { checkHistory } from "#execution/compaction/check.js";
import { isRetryableStatus } from "#execution/model-port/call/errors.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  applyConversationCacheControl,
  applySystemCacheBreakpoint,
} from "#execution/model-port/prompt-cache.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { CompactionResultOverLimitError } from "#shared/compaction-over-limit-error.js";
import { isObject } from "#shared/guards.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;

function countAnthropicCacheBreakpoints(messages: readonly ModelMessage[]): number {
  let count = 0;
  const hasCacheControl = (providerOptions: unknown): boolean => {
    if (!isObject(providerOptions)) return false;
    const anth = providerOptions.anthropic;
    return isObject(anth) && (anth.cacheControl !== undefined || anth.cache_control !== undefined);
  };
  for (const message of messages) {
    if (hasCacheControl(message.providerOptions)) count += 1;
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (isObject(part) && "providerOptions" in part && hasCacheControl(part.providerOptions)) {
          count += 1;
        }
      }
    }
  }
  return count;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateValidConversation(seed: number): HarnessModelMessage[] {
  const next = mulberry32(seed);
  const turns = 2 + Math.floor(next() * 4);
  const out: HarnessModelMessage[] = [];
  for (let i = 0; i < turns; i += 1) {
    out.push(createUserMessage("user", `user-${seed}-${i}`));
    if (next() < 0.6) {
      const callId = `call_${seed}_${i}`;
      out.push({
        content: [
          {
            input: { index: i },
            toolCallId: callId,
            toolName: "lookup",
            type: "tool-call",
          },
        ],
        role: "assistant",
      });
      out.push({
        content: [
          {
            output: { type: "json", value: { ok: true, turn: i } },
            toolCallId: callId,
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
      });
    }
    out.push({
      content: [{ text: `assistant-${seed}-${i}`, type: "text" }],
      role: "assistant",
    });
  }
  return out;
}

describe("model-port and compaction wire invariants (seeded property fuzzer)", () => {
  it("preserves codec round-trips, checkHistory invariants, and <= 4 Anthropic cache breakpoints across 30 seeds", () => {
    const cache = { ttl: "5m" as const };
    for (let seed = 1; seed <= 30; seed += 1) {
      const messages = generateValidConversation(seed);
      const decoded = fromAiSdkMessages(messages);
      const reencoded = toAiSdkMessages(decoded) as HarnessModelMessage[];
      expect(checkHistory(messages, reencoded, { limit: 1_000_000 })).toHaveLength(messages.length);

      const system = applySystemCacheBreakpoint([{ content: "sys", role: "system" }], cache);
      const cached = applyConversationCacheControl(reencoded, cache);
      expect(countAnthropicCacheBreakpoints([...system, ...cached]) + 1).toBeLessThanOrEqual(
        ANTHROPIC_MAX_CACHE_BREAKPOINTS,
      );
    }
  });

  it("enforces balanced tool call/result IDs and token limits in checkHistory", () => {
    const base = generateValidConversation(3);
    const orphaned: HarnessModelMessage[] = [
      createUserMessage("user", "hi"),
      {
        content: [
          {
            output: { type: "text", value: "orphan" },
            toolCallId: "missing-call",
            toolName: "lookup",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    expect(() => checkHistory(base, orphaned, { limit: 1_000_000 })).toThrow(
      "no earlier message made",
    );

    const beforeTokens = estimateTokens(base);
    expect(() => checkHistory(base, base, { limit: Math.max(1, beforeTokens - 1) })).toThrow(
      CompactionResultOverLimitError,
    );
  });

  it("enforces context-limit invariants through production compaction", async () => {
    const overLimitModel = createScriptedModel(() => "ok", {
      modelId: "wire-limit-test",
      provider: "anthropic",
    });
    const overLimitSession = createCoreSession({
      agent: {
        harness: defineHarness({
          compact: async (ctx) => {
            const history = await ctx.getHistory();
            return history.length >= 2
              ? [
                  ...history,
                  { content: "oversized payload ".repeat(500), kind: "user", role: "user" },
                ]
              : undefined;
          },
        }),
        model: overLimitModel.model,
        modelContextWindowTokens: 500,
      },
      storage: memory(),
    });
    try {
      await overLimitSession.send("first turn");
      const result = await overLimitSession.send("trigger over-limit compaction");
      expect(result.settledTurn?.isError).toBe(true);
      expect(result.settledTurn?.output).toContain("the limit is");
    } finally {
      overLimitSession.close();
    }
  });

  it("handles 15,000-deep nested tool-result JSON without stack overflow in estimateTokens", () => {
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 15_000; i += 1) {
      deep = { child: deep };
    }
    const msg: ModelMessage = {
      content: [
        {
          output: { type: "json", value: deep as never },
          toolCallId: "deep-1",
          toolName: "deep_tool",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    expect(() => estimateTokens([msg])).not.toThrow();
    expect(estimateTokens([msg])).toBeGreaterThan(1_000);
  });

  it("treats HTTP 409 consistently as retryable", () => {
    expect(isRetryableStatus(409)).toBe(true);
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
  });
});
