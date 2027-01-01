import type { AssistantModelMessage, ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

import {
  anthropicNativeCompaction,
  anthropicUnreadableWarning,
  holdsAnthropicCompaction,
  supportsAnthropicCompaction,
  withoutAnthropicCompaction,
} from "#execution/compaction/anthropic.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { withClientContext } from "#execution/step/prompt.js";
import type { HarnessCompactContext } from "#shared/harness-definition.js";

function signedBlock(text = "Compacted summary."): AssistantModelMessage {
  return {
    content: [
      {
        providerOptions: { anthropic: { signature: "sig_123", type: "compaction" } },
        text,
        type: "text",
      },
    ],
    role: "assistant",
  };
}

function unsignedBlock(): ModelMessage {
  return {
    content: [
      {
        providerOptions: { anthropic: { type: "compaction" } },
        text: "Unsigned summary.",
        type: "text",
      },
    ],
    role: "assistant",
  };
}

function makeCtx(
  overrides: Partial<HarnessCompactContext> & {
    readonly history?: readonly EveModelMessage[];
  } = {},
): HarnessCompactContext {
  const { history, ...rest } = overrides;
  const messages: readonly EveModelMessage[] = history ?? [
    { content: "Earlier request.", kind: "user", role: "user" },
    { content: "Earlier answer.", role: "assistant" },
    { content: "Current request.", kind: "user", role: "user" },
  ];
  return {
    abortSignal: new AbortController().signal,
    call: vi.fn(async () => ({
      finishReason: "stop",
      messages: fromAiSdkMessages([signedBlock()]),
      text: "Compacted summary.",
    })),
    channel: { kind: "unknown", metadata: {} },
    estimate: (msgs) => msgs.length * 100,
    fixedTokens: 0,
    getHistory: async () => messages,
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: {
      contextWindowTokens: 1_000,
      id: "anthropic/claude-sonnet-4-6",
      provider: "gateway",
    },
    now: new Date(0),
    overflow: false,
    requested: true,
    session: { id: "s1" } as never,
    tokens: 950,
    tuning: { estimateRatio: 1, recompacting: false, summaryRatio: 1 },
    turn: null,
    view: {} as never,
    ...rest,
  };
}

describe("anthropic native compaction", () => {
  it("recognizes Anthropic models that support on-demand compaction and rejects older ones", () => {
    expect(
      supportsAnthropicCompaction({ modelId: "anthropic/claude-sonnet-4-6", provider: "gateway" }),
    ).toBe(true);
    expect(
      supportsAnthropicCompaction({ modelId: "anthropic/claude-opus-4.6", provider: "gateway" }),
    ).toBe(true);
    expect(
      supportsAnthropicCompaction({ modelId: "anthropic/claude-opus-4.7", provider: "gateway" }),
    ).toBe(true);
    expect(
      supportsAnthropicCompaction({ modelId: "anthropic/claude-opus-4.8", provider: "gateway" }),
    ).toBe(true);
    expect(
      supportsAnthropicCompaction({ modelId: "anthropic/claude-sonnet-4.6", provider: "gateway" }),
    ).toBe(true);
    expect(
      supportsAnthropicCompaction({ modelId: "claude-opus-4-6-20260501", provider: "anthropic" }),
    ).toBe(true);
    expect(
      supportsAnthropicCompaction({ modelId: "anthropic/claude-sonnet-4-5", provider: "gateway" }),
    ).toBe(false);
    expect(supportsAnthropicCompaction({ modelId: "openai/gpt-5", provider: "gateway" })).toBe(
      false,
    );
  });

  it("requests compaction with turn prefix and preserves trailing user messages", async () => {
    const ctx = makeCtx();
    const history = await ctx.getHistory();
    const kept = await anthropicNativeCompaction.compact(ctx, 0.9);

    expect(ctx.call).toHaveBeenCalledWith({
      messages: history.slice(0, 2),
      promptCache: "turn",
      providerOptions: { anthropic: { compaction: { type: "summarize" } } },
      tools: "turn",
    });
    expect(kept).toHaveLength(2);
    expect(holdsAnthropicCompaction(toAiSdkMessages([kept![0]!])[0])).toBe(true);
    expect(kept![1]).toEqual(history[2]);
  });

  it("rejects compaction replies without a compaction block or with an unsigned block", async () => {
    const noBlock = makeCtx({
      call: async () => ({
        finishReason: "stop",
        messages: [{ content: "Plain text.", role: "assistant" }],
        text: "Plain text.",
      }),
    });
    await expect(anthropicNativeCompaction.compact(noBlock, 0.9)).rejects.toThrow(
      "without a compaction block (finish reason: stop)",
    );

    const unsigned = makeCtx({
      call: async () => ({
        finishReason: "stop",
        messages: fromAiSdkMessages([unsignedBlock()]),
        text: "Unsigned summary.",
      }),
    });
    await expect(anthropicNativeCompaction.compact(unsigned, 0.9)).rejects.toThrow(
      "unsigned compaction block",
    );
  });

  it("strips Anthropic compaction blocks and warns on unreadable models", () => {
    const history: ModelMessage[] = [signedBlock(), { content: "Next.", role: "user" }];
    expect(withoutAnthropicCompaction(history)).toEqual([{ content: "Next.", role: "user" }]);
    expect(
      anthropicUnreadableWarning(history, { modelId: "gpt-5", provider: "openai.responses" }),
    ).toContain("Anthropic compaction block");
  });

  it("pins gateway.only to anthropic, rejects conflicting gateway.only, and inserts continuation when needed", () => {
    const block = signedBlock();
    const prepared = anthropicNativeCompaction.prepare({
      gateway: true,
      messages: [block, { content: "Follow-up assistant.", role: "assistant" }],
      providerOptions: undefined,
    });
    expect(prepared.providerOptions).toEqual({ gateway: { only: ["anthropic"] } });
    expect(prepared.messages[1]).toEqual({ content: "Continue.", role: "user" });

    expect(() =>
      anthropicNativeCompaction.prepare({
        gateway: true,
        messages: [block],
        providerOptions: { gateway: { only: ["bedrock"] } },
      }),
    ).toThrow("excludes anthropic");
  });

  it("sends the compaction block first when client context lands ahead of it", () => {
    const after: AssistantModelMessage = { content: "Tool output.", role: "assistant" };
    const messages = withClientContext({
      clientContext: { insertionIndex: 0, messages: ["Client context."], turnId: "t1" },
      messages: [signedBlock(), after],
    });
    const prepared = anthropicNativeCompaction.prepare({
      gateway: false,
      messages,
      providerOptions: undefined,
    });
    expect(holdsAnthropicCompaction(prepared.messages[0])).toBe(true);
    expect(prepared.messages.slice(1)).toEqual([
      expect.objectContaining({ content: "Client context.", role: "user" }),
      { content: "Continue.", role: "user" },
      after,
    ]);
  });

  it("still sends Continue when client context alone precedes the compaction block", () => {
    const messages = withClientContext({
      clientContext: { insertionIndex: 0, messages: ["Client context."], turnId: "t1" },
      messages: [signedBlock()],
    });
    const prepared = anthropicNativeCompaction.prepare({
      gateway: false,
      messages,
      providerOptions: undefined,
    });
    expect(holdsAnthropicCompaction(prepared.messages[0])).toBe(true);
    expect(prepared.messages.slice(1)).toEqual([
      expect.objectContaining({ content: "Client context.", role: "user" }),
      { content: "Continue.", role: "user" },
    ]);
  });

  it("keeps leading system messages ahead of a relocated compaction block", () => {
    const sys1: ModelMessage = { content: "System 1.", role: "system" };
    const sys2: ModelMessage = { content: "System 2.", role: "system" };
    const context: ModelMessage = { content: "Client context.", role: "user" };
    const user: ModelMessage = { content: "Next.", role: "user" };
    const after: AssistantModelMessage = { content: "Tool output.", role: "assistant" };
    const block = signedBlock();

    expect(
      anthropicNativeCompaction.prepare({
        gateway: false,
        messages: [sys1, sys2, context, block, user],
        providerOptions: undefined,
      }).messages,
    ).toEqual([sys1, sys2, block, context, user]);

    expect(
      anthropicNativeCompaction.prepare({
        gateway: false,
        messages: [sys1, context, block, after],
        providerOptions: undefined,
      }).messages,
    ).toEqual([sys1, block, context, { content: "Continue.", role: "user" }, after]);

    const streamedBlock: AssistantModelMessage = {
      content: [
        {
          kind: "anthropic.message_start",
          providerOptions: { anthropic: { id: "msg_1", model: "claude" } },
          type: "custom",
        },
        ...(block.content as Exclude<AssistantModelMessage["content"], string>),
      ],
      role: "assistant",
    };
    expect(
      anthropicNativeCompaction.prepare({
        gateway: false,
        messages: [sys1, context, streamedBlock, user],
        providerOptions: undefined,
      }).messages,
    ).toEqual([sys1, streamedBlock, context, user]);
  });

  it("leaves unsigned threshold compaction blocks unrotated and unsplit while still pinning gateway.only", () => {
    const unsigned = unsignedBlock();
    const messages: ModelMessage[] = [
      { content: "Earlier.", role: "user" },
      unsigned,
      { content: "Follow-up.", role: "assistant" },
    ];
    const prepared = anthropicNativeCompaction.prepare({
      gateway: true,
      messages,
      providerOptions: undefined,
    });
    expect(prepared.messages).toEqual(messages);
    expect(prepared.providerOptions).toEqual({ gateway: { only: ["anthropic"] } });

    const solo = anthropicNativeCompaction.prepare({
      gateway: true,
      messages: [unsigned],
      providerOptions: undefined,
    });
    expect(solo.messages).toEqual([unsigned]);
    expect(solo.providerOptions).toEqual({ gateway: { only: ["anthropic"] } });
  });

  it("leaves mixed compaction and tool-call messages and histories with earlier non-user turns unrotated while pinning gateway.only", () => {
    const mixed: AssistantModelMessage = {
      content: [
        {
          providerOptions: { anthropic: { signature: "sig_123", type: "compaction" } },
          text: "Compacted summary.",
          type: "text",
        },
        { input: {}, toolCallId: "call_1", toolName: "lookup", type: "tool-call" },
      ],
      role: "assistant",
    };
    const toolResult: ModelMessage = {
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
    const mixedHistory: ModelMessage[] = [{ content: "Ask.", role: "user" }, mixed, toolResult];
    const preparedMixed = anthropicNativeCompaction.prepare({
      gateway: true,
      messages: mixedHistory,
      providerOptions: undefined,
    });
    expect(preparedMixed.messages).toEqual(mixedHistory);
    expect(preparedMixed.providerOptions).toEqual({ gateway: { only: ["anthropic"] } });

    const midConversation: ModelMessage[] = [
      { content: "System.", role: "system" },
      { content: "Earlier.", role: "user" },
      { content: "Earlier reply.", role: "assistant" },
      signedBlock(),
      { content: "After.", role: "assistant" },
    ];
    const preparedMid = anthropicNativeCompaction.prepare({
      gateway: true,
      messages: midConversation,
      providerOptions: undefined,
    });
    expect(preparedMid.messages).toEqual(midConversation);
    expect(preparedMid.providerOptions).toEqual({ gateway: { only: ["anthropic"] } });

    const twoRecords: ModelMessage[] = [
      signedBlock("First."),
      { content: "Middle.", role: "user" },
      signedBlock("Second."),
    ];
    const preparedTwo = anthropicNativeCompaction.prepare({
      gateway: true,
      messages: twoRecords,
      providerOptions: undefined,
    });
    expect(preparedTwo.messages).toEqual(twoRecords);
    expect(preparedTwo.providerOptions).toEqual({ gateway: { only: ["anthropic"] } });
  });

  it("keeps an existing compaction block ahead of a fallback text summary", async () => {
    const block = fromAiSdkMessages([signedBlock()])[0]!;
    const ctx = makeCtx({
      history: [block, { content: "After.", kind: "user", role: "user" }],
    });
    const fallback = vi.fn(async (inner: HarnessCompactContext): Promise<EveModelMessage[]> => {
      expect(await inner.getHistory()).toEqual([{ content: "After.", kind: "user", role: "user" }]);
      expect(inner.fixedTokens).toBe(100);
      return [{ content: "Text summary.", kind: "context.compaction", role: "user" }];
    });

    const result = await anthropicNativeCompaction.keepRecord(fallback)(ctx);
    expect(result).toEqual([
      block,
      { content: "Text summary.", kind: "context.compaction", role: "user" },
    ]);
  });
});
