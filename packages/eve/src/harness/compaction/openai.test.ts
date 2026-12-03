import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { estimateTokens } from "#harness/token-estimate.js";
import {
  appendCheckpointOf,
  estimateRatioOf,
  summaryRatioOf,
  withCompactionInternals,
  type CompactionCallRequest,
  type CompactionCallResult,
  type CompactionContext,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { JsonObject } from "#shared/json.js";

import { checkHistory } from "./check.js";

import {
  openaiNativeCompaction,
  openaiUnreadableWarning,
  withoutOpenAICompaction,
} from "./openai.js";

const record: StoredHistoryMessage = {
  content: [
    {
      kind: "openai.compaction",
      providerOptions: {
        openai: { encryptedContent: "STATE", itemId: "cmp_1", type: "compaction" },
      },
      type: "custom",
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
) => openaiNativeCompaction.prepare({ gateway, messages, providerOptions });

describe("openaiNativeCompaction.prepare", () => {
  it("adds one fixed user message after the last record when none follows it", () => {
    const wire = prepare([record, toolCall, toolResult] as ModelMessage[]).messages;

    expect(wire).toEqual([record, { content: "Continue.", role: "user" }, toolCall, toolResult]);
  });

  it("keeps the same prefix across later tool steps", () => {
    const first = prepare([record, toolCall, toolResult] as ModelMessage[]).messages;
    const second = prepare([
      record,
      toolCall,
      toolResult,
      toolCall,
      toolResult,
    ] as ModelMessage[]).messages;

    expect(second.slice(0, first.length)).toEqual(first);
  });

  it("keeps the same prefix when a later turn's user message joins the wire", () => {
    const loop = prepare([record, toolCall, toolResult] as ModelMessage[]).messages;
    const nextTurn = prepare([record, toolCall, toolResult, ask] as ModelMessage[]).messages;

    expect(nextTurn.slice(0, loop.length)).toEqual(loop);
  });

  it("leaves a wire whose record is followed by a user message, or that has no record, alone", () => {
    const withUser = [record, ask, toolCall, toolResult] as ModelMessage[];
    const noRecord = [toolCall, toolResult] as ModelMessage[];

    expect(prepare(withUser).messages).toEqual(withUser);
    expect(prepare(noRecord)).toEqual({ messages: noRecord, providerOptions: undefined });
  });

  it("pins the gateway to OpenAI only when a record is on the wire", () => {
    const messages = [record, ask] as ModelMessage[];

    expect(prepare(messages, undefined, true).providerOptions).toEqual({
      gateway: { only: ["openai"] },
    });
    expect(prepare(messages, undefined, false).providerOptions).toBeUndefined();
    expect(prepare([ask] as ModelMessage[], undefined, true).providerOptions).toBeUndefined();
  });

  it("pins the gateway to OpenAI for a compaction request that holds no record yet", () => {
    const options = { openai: { compactionTrigger: true } };

    expect(prepare([ask] as ModelMessage[], options, true).providerOptions).toEqual({
      ...options,
      gateway: { only: ["openai"] },
    });
    expect(() =>
      prepare([ask] as ModelMessage[], { ...options, gateway: { only: ["anthropic"] } }, true),
    ).toThrow("excludes openai");
  });

  it("refuses a record when the agent's gateway.only excludes OpenAI", () => {
    expect(() =>
      prepare([record, ask] as ModelMessage[], { gateway: { only: ["anthropic"] } }, true),
    ).toThrow("excludes openai");
  });
});

describe("withoutOpenAICompaction", () => {
  it("removes the record and any message it empties", () => {
    const kept = { content: [{ text: "Hi", type: "text" }], role: "assistant" } as const;
    const mixed = { ...kept, content: [...record.content, ...kept.content] } as never;

    expect(withoutOpenAICompaction([record, ask, mixed])).toEqual([ask, kept]);
  });

  it("warns that a model which cannot read the record loses it, and only when one is held", () => {
    const model = { modelId: "claude", provider: "anthropic" };

    expect(openaiUnreadableWarning([record], model)).toContain("anthropic claude cannot read");
    expect(openaiUnreadableWarning([ask], model)).toBeUndefined();
  });
});

describe("openaiNativeCompaction.isTrigger", () => {
  it("is true only for the compaction trigger option", () => {
    expect(openaiNativeCompaction.isTrigger({ openai: { compactionTrigger: true } })).toBe(true);
    expect(openaiNativeCompaction.isTrigger({ openai: { store: false } })).toBe(false);
    expect(openaiNativeCompaction.isTrigger(undefined)).toBe(false);
  });
});

function compact(history: readonly StoredHistoryMessage[]) {
  const sent: (readonly StoredHistoryMessage[])[] = [];
  const requests: CompactionCallRequest[] = [];
  const ctx = {
    call: async (request: CompactionCallRequest) => {
      requests.push(request);
      sent.push(request.messages);
      return { messages: [record] } as CompactionCallResult;
    },
    history,
    model: { contextWindowTokens: 1_000, modelId: "gpt-5", provider: "openai.responses" },
    overflow: false,
    requested: true,
    tokens: 10,
  } as CompactionContext;
  const result = openaiNativeCompaction.compact(ctx, 0.5);
  return { requests, result, sent };
}

describe("openaiNativeCompaction.compact", () => {
  it("keeps the turn's trailing user messages out of the request and stores them after the record", async () => {
    const earlier = [
      { content: "Before", kind: "user", role: "user" } as const,
      toolCall,
      toolResult,
    ];
    const context: StoredHistoryMessage = { content: "Page", kind: "context.state", role: "user" };
    const { result, sent } = compact([...earlier, context, ask]);

    expect(await result).toEqual([record, context, ask]);
    expect(sent).toEqual([earlier]);
  });

  it("compacts a history that holds only user messages and stores nothing after the record", async () => {
    const history = [
      { content: "First", kind: "user", role: "user" } as const,
      { content: "Delegated result", kind: "task.result", role: "user" } as const,
    ];
    const { result, sent } = compact(history);

    expect(await result).toEqual([record]);
    expect(sent).toEqual([history]);
  });

  it("sends a mid-tool-loop history as it is and stores only the record", async () => {
    const history = [record, toolCall, toolResult];
    const { result, sent } = compact(history);

    expect(await result).toEqual([record]);
    expect(sent).toEqual([history]);
  });

  it("sends the turn's tools and prompt cache with OpenAI's compaction trigger", async () => {
    const { requests, result } = compact([ask, toolCall, toolResult]);

    await result;

    expect(requests[0]).toMatchObject({
      promptCache: "turn",
      providerOptions: { openai: { compactionTrigger: true } },
      tools: "turn",
    });
  });

  it("does nothing while the history only awaits a reply after a record", async () => {
    const { result, sent } = compact([record, ask]);

    expect(await result).toBeUndefined();
    expect(sent).toEqual([]);
  });
});

describe("openaiNativeCompaction.keepRecord", () => {
  const filler = "x".repeat(4_000);
  const answer: StoredHistoryMessage = {
    content: [{ text: filler, type: "text" }],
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

  const context = (
    history: readonly StoredHistoryMessage[],
    overrides = {},
    internals: { readonly appendCheckpoint?: boolean } = {},
  ) =>
    withCompactionInternals(
      {
        estimate: (messages: readonly StoredHistoryMessage[]) => estimateTokens(messages),
        fixedTokens: 100,
        history,
        model: { contextWindowTokens: 100_000, modelId: "gpt-5", provider: "openai.responses" },
        overflow: false,
        requested: true,
        tokens: 5_000,
        ...overrides,
      } as CompactionContext,
      {
        appendCheckpoint: true,
        estimateRatio: 1.5,
        recompacting: false,
        summaryRatio: 2,
        ...internals,
      },
    );

  it("summarizes only what follows the last record and puts the record first", async () => {
    const { seen, summarize } = summarizing();
    const history = [record, ask, answer, { content: "Now", kind: "user", role: "user" } as const];

    const kept = await openaiNativeCompaction.keepRecord(summarize)(context(history));

    expect(kept![0]).toEqual(record);
    expect(seen[0]!.history).toEqual(history.slice(1));
    expect(() => checkHistory(history as never, kept as never, { limit: 100_000 })).not.toThrow();
  });

  it("moves the record's tokens from the history to the fixed part, once", async () => {
    const { seen, summarize } = summarizing();
    const ctx = context([record, ask, answer]);

    await openaiNativeCompaction.keepRecord(summarize)(ctx);

    const spent = ctx.estimate([record]);
    expect(seen[0]!.fixedTokens).toBe(ctx.fixedTokens + spent);
    expect(seen[0]!.tokens).toBe(ctx.tokens - spent);
  });

  it("keeps the measured ratios of the context it summarizes", async () => {
    const { seen, summarize } = summarizing();

    await openaiNativeCompaction.keepRecord(summarize)(context([record, ask, answer]));

    expect(estimateRatioOf(seen[0]!)).toBe(1.5);
    expect(summaryRatioOf(seen[0]!)).toBe(2);
  });

  it("keeps the context's place for the checkpoint", async () => {
    const { seen, summarize } = summarizing();

    await openaiNativeCompaction.keepRecord(summarize)(context([record, ask, answer]));
    await openaiNativeCompaction.keepRecord(summarize)(
      context([record, ask, answer], {}, { appendCheckpoint: false }),
    );

    expect(appendCheckpointOf(seen[0]!)).toBe(true);
    expect(appendCheckpointOf(seen[1]!)).toBe(false);
  });

  it("summarizes the whole history when it holds no record, and does nothing when only the record is left", async () => {
    const { seen, summarize } = summarizing();
    const history = [ask, answer];

    await openaiNativeCompaction.keepRecord(summarize)(context(history));
    expect(seen[0]!.history).toEqual(history);
    expect(await openaiNativeCompaction.keepRecord(summarize)(context([record]))).toBeUndefined();
    expect(seen).toHaveLength(1);
  });
});
