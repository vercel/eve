import type { ModelMessage, ToolSet } from "ai";
import { describe, expect, it } from "vitest";

import { createFrameworkUserMessage, markEphemeral } from "#harness/messages.js";
import {
  applyConversationCacheControl,
  applyDurableTailCacheBreakpoint,
  applyLastToolCacheBreakpoint,
  applySystemCacheBreakpoint,
  mergeGatewayAutoCaching,
  omitGatewayAutoCaching,
  omitPromptCaching,
} from "#harness/prompt-cache.js";

const fiveMinutes = { ttl: "5m" } as const;
const marker = {
  anthropic: { cacheControl: { type: "ephemeral" } },
  bedrock: { cachePoint: { type: "default" } },
};

describe("Anthropic cache breakpoints with a 1-hour TTL", () => {
  it("carry the TTL on every breakpoint in both provider namespaces", () => {
    const oneHour = { ttl: "1h" } as const;
    const hourMarker = {
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
      bedrock: { cachePoint: { type: "default", ttl: "1h" } },
    };
    const tools = applyLastToolCacheBreakpoint(
      { only: { description: "one" } } as unknown as ToolSet,
      oneHour,
    ) as Record<string, { providerOptions?: unknown }>;
    const system = applySystemCacheBreakpoint([{ role: "system", content: "rules" }], oneHour);
    const messages = applyConversationCacheControl(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo" },
        { role: "user", content: "hi2" },
      ],
      oneHour,
    );

    expect(tools.only?.providerOptions).toEqual(hourMarker);
    expect(system[0]?.providerOptions).toEqual(hourMarker);
    expect(messages.map((message) => message.providerOptions)).toEqual([
      undefined,
      hourMarker,
      hourMarker,
    ]);
  });
});

describe("mergeGatewayAutoCaching", () => {
  it("creates a fresh gateway block when base is undefined", () => {
    expect(mergeGatewayAutoCaching(undefined, "openai")).toEqual({
      gateway: { caching: "auto" },
    });
  });

  it("creates a fresh gateway block when base has no gateway key", () => {
    expect(mergeGatewayAutoCaching({ someOtherProvider: { foo: "bar" } }, "openai")).toEqual({
      someOtherProvider: { foo: "bar" },
      gateway: { caching: "auto" },
    });
  });

  it("preserves existing gateway.order and adds caching", () => {
    const result = mergeGatewayAutoCaching(
      { gateway: { order: ["anthropic", "bedrock"] } },
      "openai",
    );
    expect(result).toEqual({
      gateway: { order: ["anthropic", "bedrock"], caching: "auto" },
    });
  });

  it("respects an explicit author override of gateway.caching", () => {
    expect(mergeGatewayAutoCaching({ gateway: { caching: false } }, "anthropic")).toEqual({
      gateway: { caching: false },
    });
  });

  it("anchors a breakpoint on the system prompt for Anthropic models", () => {
    expect(mergeGatewayAutoCaching(undefined, "anthropic")).toEqual({
      gateway: { caching: "auto", cacheAnchorMessageIndex: 0 },
    });
  });

  it("keeps an author's own anchor index", () => {
    expect(
      mergeGatewayAutoCaching({ gateway: { cacheAnchorMessageIndex: 2 } }, "anthropic"),
    ).toEqual({ gateway: { caching: "auto", cacheAnchorMessageIndex: 2 } });
  });

  it("does not mutate the input object", () => {
    const base = { gateway: { order: ["anthropic", "bedrock"] } };
    const snapshot = JSON.parse(JSON.stringify(base));
    mergeGatewayAutoCaching(base, "anthropic");
    expect(base).toEqual(snapshot);
  });
});

describe("omitGatewayAutoCaching", () => {
  it("drops an authored automatic caching and keeps the other gateway options", () => {
    expect(
      omitGatewayAutoCaching({ gateway: { caching: "auto", order: ["anthropic"] }, other: 1 }),
    ).toEqual({ gateway: { order: ["anthropic"] }, other: 1 });
  });

  it("keeps a caching value other than auto", () => {
    expect(omitGatewayAutoCaching({ gateway: { caching: false } })).toEqual({
      gateway: { caching: false },
    });
  });

  it("passes options without a gateway block through", () => {
    expect(omitGatewayAutoCaching({ anthropic: { thinking: true } })).toEqual({
      anthropic: { thinking: true },
    });
  });

  it("does not mutate the input object", () => {
    const base = { gateway: { caching: "auto" } };
    omitGatewayAutoCaching(base);
    expect(base).toEqual({ gateway: { caching: "auto" } });
  });
});

describe("omitPromptCaching", () => {
  it("strips inherited prompt-caching keys across providers while preserving other options", () => {
    const input = {
      anthropic: {
        cacheControl: { type: "ephemeral", ttl: "1h" },
        cache_control: { type: "ephemeral" },
        thinking: { type: "adaptive" },
      },
      azure: {
        promptCacheKey: "azure-key",
        promptCacheOptions: { mode: "explicit", ttl: "30m" },
        promptCacheRetention: "24h",
        store: false,
      },
      bedrock: {
        cachePoint: { type: "default" },
        reasoningConfig: { type: "enabled" },
      },
      custom: { foo: "bar" },
      gateway: {
        cacheAnchorMessageIndex: 0,
        cacheTtl: "1h",
        cache_ttl: "1h",
        caching: "auto",
        order: ["anthropic"],
      },
      google: {
        cachedContent: "cachedContents/session",
        structuredOutputs: true,
      },
      googleVertex: {
        cacheControl: { type: "ephemeral" },
        cachedContent: "cachedContents/vertex",
        labels: { env: "prod" },
      },
      openai: {
        promptCacheKey: "authored",
        promptCacheOptions: { mode: "explicit", ttl: "30m" },
        promptCacheRetention: "24h",
        store: false,
      },
      vertex: {
        cache_control: { type: "ephemeral" },
        cachedContent: "cachedContents/vertex-legacy",
        structuredOutputs: true,
      },
    };
    const snapshot = JSON.parse(JSON.stringify(input));

    expect(omitPromptCaching(input)).toEqual({
      anthropic: { thinking: { type: "adaptive" } },
      azure: { store: false },
      bedrock: { reasoningConfig: { type: "enabled" } },
      custom: { foo: "bar" },
      gateway: { order: ["anthropic"] },
      google: { structuredOutputs: true },
      googleVertex: { labels: { env: "prod" } },
      openai: { store: false },
      vertex: { structuredOutputs: true },
    });
    expect(input).toEqual(snapshot);
  });

  it("drops emptied provider namespaces and returns undefined when only caching options remain", () => {
    expect(
      omitPromptCaching({
        anthropic: { cacheControl: { type: "ephemeral" } },
        gateway: { cacheAnchorMessageIndex: 0, caching: "auto" },
        openai: { promptCacheKey: "k", promptCacheRetention: "24h" },
      }),
    ).toBeUndefined();
    expect(omitPromptCaching(undefined)).toBeUndefined();
  });

  it("keeps explicit non-auto gateway caching settings", () => {
    expect(omitPromptCaching({ gateway: { caching: false } })).toEqual({
      gateway: { caching: false },
    });
  });
});

describe("applyLastToolCacheBreakpoint", () => {
  it("is a no-op for an empty tool set", () => {
    const tools = {} as ToolSet;
    expect(applyLastToolCacheBreakpoint(tools, fiveMinutes)).toEqual({});
  });

  it("attaches the marker only to the last tool", () => {
    const tools = {
      alpha: { description: "first" },
      beta: { description: "second" },
      gamma: { description: "third" },
    } as unknown as ToolSet;

    const result = applyLastToolCacheBreakpoint(tools, fiveMinutes) as Record<
      string,
      { description: string; providerOptions?: unknown }
    >;

    expect(result.alpha).toEqual({ description: "first" });
    expect(result.beta).toEqual({ description: "second" });
    expect(result.gamma).toEqual({
      description: "third",
      providerOptions: { ...marker },
    });
  });

  it("merges existing providerOptions on the last tool", () => {
    const tools = {
      only: {
        description: "one",
        providerOptions: { anthropic: { other: 1 }, openai: { something: 2 } },
      },
    } as unknown as ToolSet;

    const result = applyLastToolCacheBreakpoint(tools, fiveMinutes) as Record<
      string,
      { providerOptions: Record<string, unknown> } | undefined
    >;

    expect(result.only?.providerOptions).toEqual({
      ...marker,
      openai: { something: 2 },
    });
  });

  it("does not mutate the input tool set or its tools", () => {
    const tools = {
      one: { description: "first" },
      two: { description: "second" },
    } as unknown as ToolSet;
    const snapshot = JSON.parse(JSON.stringify(tools));
    applyLastToolCacheBreakpoint(tools, fiveMinutes);
    expect(tools).toEqual(snapshot);
  });
});

describe("applyConversationCacheControl", () => {
  it("returns a fresh empty array for empty input", () => {
    const input: readonly ModelMessage[] = [];
    const out = applyConversationCacheControl(input, fiveMinutes);
    expect(out).toEqual([]);
    expect(out).not.toBe(input);
  });

  it("marks a sole user message", () => {
    const messages: ModelMessage[] = [{ role: "user", content: "hi" }];
    const out = applyConversationCacheControl(messages, fiveMinutes);
    expect(out[0]).toEqual({
      role: "user",
      content: "hi",
      providerOptions: { ...marker },
    });
  });

  it("marks the last message and the most recent assistant before it", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "user", content: "hi2" },
      { role: "assistant", content: "yo2" },
    ];
    const out = applyConversationCacheControl(messages, fiveMinutes);

    expect(out[0]).toEqual({ role: "user", content: "hi" });
    expect(out[1]).toEqual({
      role: "assistant",
      content: "yo",
      providerOptions: { ...marker },
    });
    expect(out[2]).toEqual({ role: "user", content: "hi2" });
    expect(out[3]).toEqual({
      role: "assistant",
      content: "yo2",
      providerOptions: { ...marker },
    });
  });

  it("marks a trailing tool-result message so fresh tool results enter the cache", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "do the thing" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "1", toolName: "t", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "1",
            toolName: "t",
            output: { type: "text", value: "done" },
          },
        ],
      },
    ];
    const out = applyConversationCacheControl(messages, fiveMinutes);

    expect((out[2] as { providerOptions?: unknown }).providerOptions).toEqual({ ...marker });

    expect((out[1] as { providerOptions?: unknown }).providerOptions).toEqual({ ...marker });

    expect(out[0]).toEqual(messages[0]);
  });

  it("preserves existing providerOptions on marked messages", () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: "hi",
        providerOptions: { openai: { someKey: "someValue" } },
      },
    ];
    const out = applyConversationCacheControl(messages, fiveMinutes);
    expect((out[0] as { providerOptions: Record<string, unknown> }).providerOptions).toEqual({
      openai: { someKey: "someValue" },
      ...marker,
    });
  });

  it("does not mutate the input array or the input message objects", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
    ];
    const snapshot: readonly ModelMessage[] = messages.map((m) => ({ ...m }));
    const originalRef0 = messages[0];
    const originalRef1 = messages[1];

    const out = applyConversationCacheControl(messages, fiveMinutes);

    expect(messages).toEqual(snapshot);
    expect(messages[0]).toBe(originalRef0);
    expect(messages[1]).toBe(originalRef1);
    expect(out).not.toBe(messages);
    expect(out[0]).toBe(originalRef0);
    expect(out[1]).not.toBe(originalRef1);
  });

  it("skips reasoning-only assistant messages when placing the assistant cache breakpoint", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "earlier reply" },
      { role: "assistant", content: [{ type: "reasoning", text: "thinking only" }] },
      { role: "user", content: "follow up" },
    ];

    const out = applyConversationCacheControl(messages, fiveMinutes);

    expect((out[1] as { providerOptions?: unknown }).providerOptions).toEqual(marker);
    expect((out[2] as { providerOptions?: unknown }).providerOptions).toBeUndefined();
    expect((out[3] as { providerOptions?: unknown }).providerOptions).toEqual(marker);
  });

  it("skips a trailing reasoning-only or empty-text assistant message when placing the final breakpoint", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "earlier reply" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking only" },
          { type: "text", text: "" },
        ],
      },
    ];

    const out = applyConversationCacheControl(messages, fiveMinutes);

    expect((out[1] as { providerOptions?: unknown }).providerOptions).toEqual(marker);
    expect((out[2] as { providerOptions?: unknown }).providerOptions).toBeUndefined();
  });

  it("skips trailing ephemeral messages and marks the last durable message instead", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "user", content: "follow up" },
      markEphemeral(createFrameworkUserMessage("context.instruction", "Client page: /a")),
      markEphemeral(createFrameworkUserMessage("context.instruction", "Filter: open")),
    ];

    const out = applyConversationCacheControl(messages, fiveMinutes);

    expect(out.map((message) => message.providerOptions)).toEqual([
      undefined,
      marker,
      marker,
      undefined,
      undefined,
    ]);
  });
});

describe("applyDurableTailCacheBreakpoint", () => {
  it("marks the last cacheable durable message ahead of trailing ephemeral messages", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "first" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "1", toolName: "lookup", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "1",
            toolName: "lookup",
            output: { type: "text", value: "found" },
          },
        ],
      },
      markEphemeral(createFrameworkUserMessage("context.instruction", "Client page: /a")),
      markEphemeral(createFrameworkUserMessage("context.instruction", "Filter: open")),
    ];

    const out = applyDurableTailCacheBreakpoint(messages, fiveMinutes);

    expect(out.map((message) => message.providerOptions)).toEqual([
      undefined,
      undefined,
      marker,
      undefined,
      undefined,
    ]);
  });

  it("skips a non-cacheable assistant message immediately before the ephemeral tail", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "reasoning", text: "thinking" }] },
      markEphemeral(createFrameworkUserMessage("context.instruction", "Client page: /a")),
    ];

    const out = applyDurableTailCacheBreakpoint(messages, fiveMinutes);

    expect(out.map((message) => message.providerOptions)).toEqual([marker, undefined, undefined]);
  });

  it("leaves prompts without trailing ephemeral messages or durable messages untouched", () => {
    const durableOnly: ModelMessage[] = [{ role: "user", content: "hi" }];
    const ephemeralOnly: ModelMessage[] = [
      markEphemeral(createFrameworkUserMessage("context.instruction", "Client page: /a")),
    ];

    expect(applyDurableTailCacheBreakpoint(durableOnly, fiveMinutes)).toEqual(durableOnly);
    expect(applyDurableTailCacheBreakpoint(ephemeralOnly, fiveMinutes)).toEqual(ephemeralOnly);
  });
});

describe("applyLastToolCacheBreakpoint", () => {
  it("skips trailing provider tools when placing the last-tool cache breakpoint", () => {
    const tools = applyLastToolCacheBreakpoint(
      {
        read_file: { description: "read" },
        web_search: { type: "provider", id: "anthropic.web_search" },
      } as unknown as ToolSet,
      fiveMinutes,
    ) as Record<string, { providerOptions?: unknown }>;

    expect(tools.read_file?.providerOptions).toEqual(marker);
    expect(tools.web_search?.providerOptions).toBeUndefined();
  });
});
