import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import {
  ANTHROPIC_MAX_CACHE_BREAKPOINTS,
  checkHistory,
  countAnthropicCacheBreakpoints,
  validateWireHistory,
} from "#execution/compaction/check.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { isRetryableStatus } from "#execution/model-port/call/errors.js";
import { createUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { CompactionResultOverLimitError } from "#shared/compaction-over-limit-error.js";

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
  it("preserves codec round-trips and wire invariants across 30 deterministic seeds", () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const messages = generateValidConversation(seed);
      expect(validateWireHistory(messages)).toEqual([]);

      const decoded = fromAiSdkMessages(messages);
      const reencoded = toAiSdkMessages(decoded) as ModelMessage[];
      expect(validateWireHistory(reencoded)).toEqual([]);
      expect(reencoded.length).toBe(messages.length);
    }
  });

  it("enforces Anthropic <= 4 cache breakpoints and balanced tool call/result IDs", () => {
    const tooManyBreakpoints: ModelMessage[] = Array.from({ length: 5 }, (_, i) => ({
      content: [{ text: `m-${i}`, type: "text" }],
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      role: "user",
    }));
    expect(countAnthropicCacheBreakpoints(tooManyBreakpoints)).toBe(5);
    expect(validateWireHistory(tooManyBreakpoints)).toEqual([
      expect.objectContaining({ code: "anthropic-cache-breakpoints-exceeded" }),
    ]);
    expect(
      validateWireHistory(tooManyBreakpoints.slice(0, ANTHROPIC_MAX_CACHE_BREAKPOINTS)),
    ).toEqual([]);

    const orphaned: ModelMessage[] = [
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
    expect(validateWireHistory(orphaned)).toEqual([
      expect.objectContaining({ code: "orphaned-tool-result" }),
    ]);
  });

  it("enforces shrinking token count when requireShrink is set in checkHistory", () => {
    const before = generateValidConversation(7);
    const beforeTokens = estimateTokens(before);
    expect(() =>
      checkHistory(before, before, { limit: beforeTokens + 10_000, requireShrink: true }),
    ).toThrow(CompactionResultOverLimitError);

    const smaller = before.slice(-2);
    expect(
      checkHistory(before, smaller, { limit: beforeTokens + 10_000, requireShrink: true }),
    ).toHaveLength(2);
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
