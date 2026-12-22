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

function makeCtx(overrides: Partial<HarnessCompactContext> = {}): HarnessCompactContext {
  return {
    abortSignal: new AbortController().signal,
    call: vi.fn(async () => ({
      finishReason: "stop",
      messages: fromAiSdkMessages([signedBlock()]),
      text: "Compacted summary.",
    })),
    channel: { kind: "unknown", metadata: {} },
    estimate: (messages) => messages.length * 100,
    fixedTokens: 0,
    history: [
      { content: "Earlier request.", kind: "user", role: "user" },
      { content: "Earlier answer.", role: "assistant" },
      { content: "Current request.", kind: "user", role: "user" },
    ],
    input: "",
    instructions: [],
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
    tools: {},
    tuning: { estimateRatio: 1, recompacting: false, summaryRatio: 1 },
    turn: null,
    view: {} as never,
    ...overrides,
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
    const kept = await anthropicNativeCompaction.compact(ctx, 0.9);

    expect(ctx.call).toHaveBeenCalledWith({
      messages: ctx.history.slice(0, 2),
      promptCache: "turn",
      providerOptions: { anthropic: { compaction: { type: "summarize" } } },
      tools: "turn",
    });
    expect(kept).toHaveLength(2);
    expect(holdsAnthropicCompaction(toAiSdkMessages([kept![0]!])[0])).toBe(true);
    expect(kept![1]).toEqual(ctx.history[2]);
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

  it("keeps messages that precede the compaction block after it", async () => {
    const block = fromAiSdkMessages([signedBlock()])[0]!;
    const context: EveModelMessage = {
      content: "Client context.",
      kind: "context.instruction",
      role: "user",
    };
    const ctx = makeCtx({
      history: [context, block, { content: "After.", kind: "user", role: "user" }],
    });
    const fallback = vi.fn(async (): Promise<EveModelMessage[]> => [
      { content: "Text summary.", kind: "context.compaction", role: "user" },
    ]);

    const result = await anthropicNativeCompaction.keepRecord(fallback)(ctx);
    expect(result).toEqual([
      block,
      context,
      { content: "Text summary.", kind: "context.compaction", role: "user" },
    ]);
  });

  it("keeps an existing compaction block ahead of a fallback text summary", async () => {
    const block = fromAiSdkMessages([signedBlock()])[0]!;
    const ctx = makeCtx({
      history: [block, { content: "After.", kind: "user", role: "user" }],
    });
    const fallback = vi.fn(async (inner: HarnessCompactContext): Promise<EveModelMessage[]> => {
      expect(inner.history).toEqual([{ content: "After.", kind: "user", role: "user" }]);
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
