import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  type CompactionCallRequest,
  type CompactionCallResult,
  type CompactionContext,
  estimateRatioOf,
  summaryRatioOf,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { JsonObject } from "#shared/json.js";

import {
  anthropicNativeCompaction,
  anthropicUnreadableWarning,
  supportsAnthropicCompaction,
  withoutAnthropicCompaction,
} from "./anthropic.js";

const summary: StoredHistoryMessage = {
  content: [
    {
      providerOptions: { anthropic: { signature: "SIG", type: "compaction" } },
      text: "EARLIER-SUMMARY",
      type: "text",
    },
  ],
  role: "assistant",
};

const ask: StoredHistoryMessage = { content: "Ask", kind: "user", role: "user" };
const toolCall: StoredHistoryMessage = {
  content: [{ input: {}, toolCallId: "call_1", toolName: "lookup", type: "tool-call" }],
  role: "assistant",
};
const toolResult: StoredHistoryMessage = {
  content: [
    {
      output: { type: "text", value: "ok" },
      toolCallId: "call_1",
      toolName: "lookup",
      type: "tool-result",
    },
  ],
  role: "tool",
};

const prepare = (
  messages: readonly ModelMessage[],
  providerOptions?: Record<string, JsonObject>,
  gateway = false,
) => anthropicNativeCompaction.prepare({ gateway, messages, providerOptions });

describe("supportsAnthropicCompaction", () => {
  it.each([
    ["anthropic", "claude-sonnet-4-6", true],
    ["anthropic", "claude-opus-4-7", true],
    ["anthropic", "claude-sonnet-5-5", true],
    ["anthropic", "claude-haiku-5", true],
    ["anthropic.messages", "claude-opus-5", true],
    ["bedrock", "anthropic.claude-sonnet-4-6-v1:0", true],
    ["gateway", "anthropic/claude-opus-4-8", true],
    ["anthropic", "claude-sonnet-4-5", false],
    ["anthropic", "claude-opus-4-1", false],
    ["anthropic", "claude-3-haiku-20240307", false],
    ["gateway", "openai/gpt-5", false],
    ["google", "claude-opus-5", false],
  ])("%s %s is %s", (provider, modelId, expected) => {
    expect(supportsAnthropicCompaction({ modelId, provider })).toBe(expected);
  });
});

describe("anthropicNativeCompaction.prepare", () => {
  it("adds one fixed user message after the last summary when none follows it", () => {
    const wire = prepare([summary, toolCall, toolResult] as ModelMessage[]).messages;

    expect(wire).toEqual([summary, { content: "Continue.", role: "user" }, toolCall, toolResult]);
  });

  it("leaves a wire whose summary is followed by a user message, or that has no summary, alone", () => {
    const withUser = [summary, ask, toolCall, toolResult] as ModelMessage[];
    const noSummary = [toolCall, toolResult] as ModelMessage[];

    expect(prepare(withUser).messages).toEqual(withUser);
    expect(prepare(noSummary)).toEqual({ messages: noSummary, providerOptions: undefined });
  });

  it("pins the gateway to Anthropic only when a summary or a compaction request is on the wire", () => {
    const options = { anthropic: { compaction: { type: "summarize" } } };

    expect(prepare([summary, ask] as ModelMessage[], undefined, true).providerOptions).toEqual({
      gateway: { only: ["anthropic"] },
    });
    expect(prepare([ask] as ModelMessage[], undefined, true).providerOptions).toBeUndefined();
    expect(prepare([ask] as ModelMessage[], options, true).providerOptions).toEqual({
      ...options,
      gateway: { only: ["anthropic"] },
    });
  });

  it("refuses a summary the agent's gateway.only excludes", () => {
    expect(() =>
      prepare([summary, ask] as ModelMessage[], { gateway: { only: ["openai"] } }, true),
    ).toThrow("excludes anthropic");
  });
});

describe("withoutAnthropicCompaction", () => {
  it("removes the summary block and any message it empties", () => {
    const kept = { content: [{ text: "Hi", type: "text" }], role: "assistant" } as const;
    const mixed = { ...kept, content: [...summary.content, ...kept.content] } as never;

    expect(withoutAnthropicCompaction([summary, ask, mixed])).toEqual([ask, kept]);
  });

  it("warns that a model which cannot read the block loses it, and only when one is held", () => {
    const model = { modelId: "gpt-5", provider: "openai" };

    expect(anthropicUnreadableWarning([summary], model)).toContain("openai gpt-5 cannot read");
    expect(anthropicUnreadableWarning([ask], model)).toBeUndefined();
  });
});

describe("anthropicNativeCompaction.isTrigger", () => {
  it("is true only for the compaction request option", () => {
    expect(anthropicNativeCompaction.isTrigger({ anthropic: { compaction: {} } })).toBe(true);
    expect(anthropicNativeCompaction.isTrigger({ anthropic: { effort: "high" } })).toBe(false);
    expect(anthropicNativeCompaction.isTrigger(undefined)).toBe(false);
  });
});

function compact(
  history: readonly StoredHistoryMessage[],
  reply: CompactionCallResult | Error = { messages: [summary], finishReason: "other", text: "" },
) {
  const sent: (readonly StoredHistoryMessage[])[] = [];
  const requests: CompactionCallRequest[] = [];
  const ctx = {
    call: async (request: CompactionCallRequest) => {
      requests.push(request);
      sent.push(request.messages);
      if (reply instanceof Error) throw reply;
      return reply;
    },
    history,
    model: { contextWindowTokens: 1_000, modelId: "claude-sonnet-4-6", provider: "anthropic" },
    overflow: false,
    requested: true,
    tokens: 10,
  } as CompactionContext;
  return { requests, result: anthropicNativeCompaction.compact(ctx, 0.5), sent };
}

describe("anthropicNativeCompaction.compact", () => {
  it("keeps the turn's trailing user messages out of the request and stores them after the summary", async () => {
    const earlier = [
      { content: "Before", kind: "user", role: "user" } as const,
      toolCall,
      toolResult,
    ];
    const context: StoredHistoryMessage = { content: "Page", kind: "context.state", role: "user" };
    const { result, sent } = compact([...earlier, context, ask]);

    expect(await result).toEqual([summary, context, ask]);
    expect(sent).toEqual([earlier]);
  });

  it("sends the turn's tools and prompt cache with the compaction request", async () => {
    const { requests, result } = compact([ask, toolCall, toolResult]);

    await result;

    expect(requests[0]).toMatchObject({
      promptCache: "turn",
      providerOptions: { anthropic: { compaction: { type: "summarize" } } },
      tools: "turn",
    });
  });

  it("does nothing while the history only awaits a reply after a summary", async () => {
    const { result, sent } = compact([summary, ask]);

    expect(await result).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("refuses an answer that holds no compaction block, naming the provider's stop reason", async () => {
    const { result } = compact([ask], {
      finishReason: "stop",
      messages: [{ content: "Noted.", role: "assistant" }],
      rawFinishReason: "end_turn",
      text: "Noted.",
    });

    await expect(result).rejects.toThrow(
      "without a compaction block (raw finish reason: end_turn)",
    );
  });

  it("refuses an unsigned compaction block, which cannot be replayed", async () => {
    const { result } = compact([ask], {
      finishReason: "other",
      messages: [
        {
          content: [
            {
              providerOptions: { anthropic: { type: "compaction" } },
              text: "EARLIER-SUMMARY",
              type: "text",
            },
          ],
          role: "assistant",
        },
      ],
      rawFinishReason: "compaction",
      text: "EARLIER-SUMMARY",
    });

    await expect(result).rejects.toThrow("unsigned compaction block");
  });
});

describe("anthropicNativeCompaction.keepRecord", () => {
  const answer: StoredHistoryMessage = {
    content: [{ text: "x".repeat(4_000), type: "text" }],
    role: "assistant",
  };

  function summarizing() {
    const seen: CompactionContext[] = [];
    const summarize = async (ctx: CompactionContext) => {
      seen.push(ctx);
      return [
        { content: "SUMMARY", kind: "context.compaction", role: "user" } as const,
        ...ctx.history.slice(-1),
      ] satisfies StoredHistoryMessage[];
    };
    return { seen, summarize };
  }

  const context = (history: readonly StoredHistoryMessage[]) =>
    withCompactionInternals(
      {
        estimate: (messages: readonly StoredHistoryMessage[]) => estimateTokens(messages),
        fixedTokens: 100,
        history,
        model: {
          contextWindowTokens: 100_000,
          modelId: "claude-sonnet-4-6",
          provider: "anthropic",
        },
        overflow: false,
        requested: true,
        tokens: 5_000,
      } as CompactionContext,
      { estimateRatio: 1.5, recompacting: false, summaryRatio: 2 },
    );

  it("summarizes only what follows the last summary and puts it first", async () => {
    const { seen, summarize } = summarizing();
    const history = [summary, ask, answer, { content: "Now", kind: "user", role: "user" } as const];

    const kept = await anthropicNativeCompaction.keepRecord(summarize)(context(history));

    expect(kept![0]).toEqual(summary);
    expect(seen[0]!.history).toEqual(history.slice(1));
  });

  it("moves the summary's tokens into the fixed part and keeps the measured ratios", async () => {
    const { seen, summarize } = summarizing();
    const ctx = context([summary, ask, answer]);

    await anthropicNativeCompaction.keepRecord(summarize)(ctx);

    const spent = ctx.estimate([summary]);
    expect(seen[0]!.fixedTokens).toBe(ctx.fixedTokens + spent);
    expect(seen[0]!.tokens).toBe(ctx.tokens - spent);
    expect(estimateRatioOf(seen[0]!)).toBe(1.5);
    expect(summaryRatioOf(seen[0]!)).toBe(2);
  });

  it("does nothing when only the summary is left", async () => {
    const { summarize } = summarizing();

    expect(
      await anthropicNativeCompaction.keepRecord(summarize)(context([summary])),
    ).toBeUndefined();
  });
});
