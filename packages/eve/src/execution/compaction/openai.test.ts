import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessCompactContext,
  HarnessCompactionCallRequest,
  HarnessCompactionCallResult,
} from "#shared/harness-definition.js";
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

  it("moves a standalone record ahead of preceding user context with and without a trailing user message", () => {
    const context: StoredHistoryMessage = {
      content: "Recalled memory.",
      kind: "memory.load",
      role: "user",
    };

    expect(prepare([context, record, ask] as ModelMessage[]).messages).toEqual([
      record,
      context,
      ask,
    ]);
    expect(prepare([context, record, toolCall, toolResult] as ModelMessage[]).messages).toEqual([
      record,
      context,
      { content: "Continue.", role: "user" },
      toolCall,
      toolResult,
    ]);
    expect(prepare([context, record] as ModelMessage[]).messages).toEqual([
      record,
      context,
      { content: "Continue.", role: "user" },
    ]);
  });

  it("preserves leading system messages ahead of a relocated compaction record", () => {
    const sys1: ModelMessage = { content: "System 1.", role: "system" };
    const sys2: ModelMessage = { content: "System 2.", role: "system" };
    const context: ModelMessage = { content: "Recalled memory.", role: "user" };

    expect(
      prepare([sys1, sys2, context, record as ModelMessage, ask as ModelMessage]).messages,
    ).toEqual([sys1, sys2, record, context, ask]);
    expect(prepare([sys1, context, record as ModelMessage]).messages).toEqual([
      sys1,
      record,
      context,
      { content: "Continue.", role: "user" },
    ]);
  });

  it("does not rotate or split mixed compaction plus tool-call messages or histories with earlier non-user turns while still pinning gateway.only", () => {
    const mixed: ModelMessage = {
      content: [...record.content, ...toolCall.content],
      role: "assistant",
    } as ModelMessage;
    const mixedHistory = [ask as ModelMessage, mixed, toolResult as ModelMessage];
    const preparedMixed = prepare(mixedHistory, undefined, true);
    expect(preparedMixed.messages).toEqual(mixedHistory);
    expect(preparedMixed.providerOptions).toEqual({ gateway: { only: ["openai"] } });

    const earlierTurns = [
      ask as ModelMessage,
      toolCall as ModelMessage,
      toolResult as ModelMessage,
      record as ModelMessage,
    ];
    const preparedEarlier = prepare(earlierTurns, undefined, true);
    expect(preparedEarlier.messages).toEqual(earlierTurns);
    expect(preparedEarlier.providerOptions).toEqual({ gateway: { only: ["openai"] } });

    const twoRecords = [record as ModelMessage, ask as ModelMessage, record as ModelMessage];
    const preparedTwo = prepare(twoRecords, undefined, true);
    expect(preparedTwo.messages).toEqual(twoRecords);
    expect(preparedTwo.providerOptions).toEqual({ gateway: { only: ["openai"] } });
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

const eveRecord = fromAiSdkMessages([record as ModelMessage])[0]!;
const eveAsk = fromAiSdkMessages([ask as ModelMessage])[0]!;
const eveToolCall = fromAiSdkMessages([toolCall as ModelMessage])[0]!;
const eveToolResult = fromAiSdkMessages([toolResult as ModelMessage])[0]!;

function compact(history: readonly EveModelMessage[]) {
  const sent: (readonly EveModelMessage[])[] = [];
  const requests: HarnessCompactionCallRequest[] = [];
  const ctx = {
    call: async (request: HarnessCompactionCallRequest) => {
      requests.push(request);
      sent.push(request.messages);
      return {
        finishReason: "stop",
        messages: [eveRecord],
        text: "",
      } as HarnessCompactionCallResult;
    },
    getHistory: async () => history,
    model: { contextWindowTokens: 1_000, id: "gpt-5", provider: "openai.responses" },
    overflow: false,
    requested: true,
    tokens: 10,
  } as HarnessCompactContext;
  const result = openaiNativeCompaction.compact(ctx, 0.5);
  return { requests, result, sent };
}

describe("openaiNativeCompaction.compact", () => {
  it("keeps the turn's trailing user messages out of the request and stores them after the record", async () => {
    const earlier: EveModelMessage[] = [
      { content: "Before", kind: "user", role: "user" },
      eveToolCall,
      eveToolResult,
    ];
    const context: EveModelMessage = { content: "Page", kind: "context.state", role: "user" };
    const { result, sent } = compact([...earlier, context, eveAsk]);

    expect(await result).toEqual([eveRecord, context, eveAsk]);
    expect(sent).toEqual([earlier]);
  });

  it("compacts a history that holds only user messages and stores nothing after the record", async () => {
    const history: EveModelMessage[] = [
      { content: "First", kind: "user", role: "user" },
      { content: "Delegated result", kind: "task.result", role: "user" },
    ];
    const { result, sent } = compact(history);

    expect(await result).toEqual([eveRecord]);
    expect(sent).toEqual([history]);
  });

  it("sends a mid-tool-loop history as it is and stores only the record", async () => {
    const history = [eveRecord, eveToolCall, eveToolResult];
    const { result, sent } = compact(history);

    expect(await result).toEqual([eveRecord]);
    expect(sent).toEqual([history]);
  });

  it("sends the turn's tools and prompt cache with OpenAI's compaction trigger", async () => {
    const { requests, result } = compact([eveAsk, eveToolCall, eveToolResult]);

    await result;

    expect(requests[0]).toMatchObject({
      promptCache: "turn",
      providerOptions: { openai: { compactionTrigger: true } },
      tools: "turn",
    });
  });

  it("does nothing while the history only awaits a reply after a record", async () => {
    const { result, sent } = compact([eveRecord, eveAsk]);

    expect(await result).toBeUndefined();
    expect(sent).toEqual([]);
  });
});

describe("openaiNativeCompaction.keepRecord", () => {
  const filler = "x".repeat(4_000);
  const answer: EveModelMessage = {
    content: [{ text: filler, type: "text" }],
    role: "assistant",
  };

  function summarizing() {
    const seen: HarnessCompactContext[] = [];
    const summarize = async (ctx: HarnessCompactContext): Promise<EveModelMessage[]> => {
      seen.push(ctx);
      return [
        { content: "SUMMARY", kind: "context.compaction", role: "user" },
        ...(await ctx.getHistory()).slice(-1),
      ];
    };
    return { seen, summarize };
  }

  const context = (history: readonly EveModelMessage[], overrides = {}) =>
    ({
      estimate: (messages: readonly EveModelMessage[]) => estimateTokens(toAiSdkMessages(messages)),
      fixedTokens: 100,
      getHistory: async () => history,
      model: { contextWindowTokens: 100_000, id: "gpt-5", provider: "openai.responses" },
      overflow: false,
      requested: true,
      tokens: 5_000,
      tuning: { estimateRatio: 1.5, recompacting: false, summaryRatio: 2 },
      ...overrides,
    }) as HarnessCompactContext;

  it("summarizes only what follows the last record and puts the record first", async () => {
    const { seen, summarize } = summarizing();
    const history: EveModelMessage[] = [
      eveRecord,
      eveAsk,
      answer,
      { content: "Now", kind: "user", role: "user" },
    ];

    const kept = await openaiNativeCompaction.keepRecord(summarize)(context(history));

    expect(kept![0]).toEqual(eveRecord);
    expect(await seen[0]!.getHistory()).toEqual(history.slice(1));
    expect(() =>
      checkHistory(toAiSdkMessages(history) as never, toAiSdkMessages(kept!) as never, {
        limit: 100_000,
      }),
    ).not.toThrow();
  });

  it("moves the record's tokens from the history to the fixed part, once", async () => {
    const { seen, summarize } = summarizing();
    const ctx = context([eveRecord, eveAsk, answer]);

    await openaiNativeCompaction.keepRecord(summarize)(ctx);

    const spent = ctx.estimate([eveRecord]);
    expect(seen[0]!.fixedTokens).toBe(ctx.fixedTokens + spent);
    expect(seen[0]!.tokens).toBe(ctx.tokens - spent);
  });

  it("keeps the measured ratios of the context it summarizes", async () => {
    const { seen, summarize } = summarizing();

    await openaiNativeCompaction.keepRecord(summarize)(context([eveRecord, eveAsk, answer]));

    expect(seen[0]!.tuning?.estimateRatio).toBe(1.5);
    expect(seen[0]!.tuning?.summaryRatio).toBe(2);
  });

  it("summarizes the whole history when it holds no record, and does nothing when only the record is left", async () => {
    const { seen, summarize } = summarizing();
    const history = [eveAsk, answer];

    await openaiNativeCompaction.keepRecord(summarize)(context(history));
    expect(await seen[0]!.getHistory()).toEqual(history);
    expect(
      await openaiNativeCompaction.keepRecord(summarize)(context([eveRecord])),
    ).toBeUndefined();
    expect(seen).toHaveLength(1);
  });
});
