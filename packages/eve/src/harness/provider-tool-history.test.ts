import type { ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";

import { resolveModelProfile } from "#harness/model-profile.js";
import {
  awaitedProviderToolCallIds,
  awaitsProviderToolResult,
  normalizeProviderToolHistory,
} from "#harness/provider-tool-history.js";

describe("normalizeProviderToolHistory", () => {
  it("preserves text ordering around provider-executed tool results", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "I will look that up." },
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { objective: "Current result" },
          },
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
          { type: "text", text: "The search returned no results." },
        ],
      },
    ];

    const normalized = normalizeProviderToolHistory({
      messages,
      providerExecutedOutcomeIds: new Set(["search-1"]),
    });

    expect(normalized.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "I will look that up." },
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { objective: "Current result" },
            providerExecuted: false,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "The search returned no results." }],
      },
    ]);
    expect(normalized.outcomeEndsResponse).toBe(false);
  });

  it("groups consecutive provider results without changing their order", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { objective: "First" },
          },
          {
            type: "tool-call",
            toolCallId: "search-2",
            toolName: "web_search",
            input: { objective: "Second" },
          },
          {
            type: "tool-result",
            toolCallId: "search-2",
            toolName: "web_search",
            output: { type: "json", value: { results: [2] } },
          },
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [1] } },
          },
        ],
      },
    ];

    const normalized = normalizeProviderToolHistory({
      messages,
      providerExecutedOutcomeIds: new Set(["search-1", "search-2"]),
    });

    expect(normalized.messages.map((message) => message.role)).toEqual(["assistant", "tool"]);
    expect(normalized.messages[1]?.content).toEqual([
      expect.objectContaining({ toolCallId: "search-2" }),
      expect.objectContaining({ toolCallId: "search-1" }),
    ]);
    expect(normalized.outcomeEndsResponse).toBe(true);
  });

  it("preserves native provider-owned tool history", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { query: "Current result" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
        ],
      },
    ];

    const normalized = normalizeProviderToolHistory({
      messages,
      providerExecutedOutcomeIds: new Set(["search-1"]),
    });

    expect(normalized.messages).toEqual(messages);
    expect(normalized.outcomeEndsResponse).toBe(true);
  });

  it("starts a new assistant message after native provider results so replay keeps the answer after them", () => {
    const call = (toolCallId: string) =>
      ({
        type: "tool-call",
        toolCallId,
        toolName: "web_search",
        input: { query: toolCallId },
        providerExecuted: true,
      }) as const;
    const result = (toolCallId: string) =>
      ({
        type: "tool-result",
        toolCallId,
        toolName: "web_search",
        output: { type: "json", value: { results: [toolCallId] } },
      }) as const;
    const reasoning = {
      type: "reasoning",
      text: "Search both.",
      providerOptions: { anthropic: { signature: "sig" } },
    } as const;
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          reasoning,
          { type: "text", text: "I'll look both up." },
          call("search-1"),
          call("search-2"),
          result("search-1"),
          result("search-2"),
          { type: "text", text: "The Knicks and the Hurricanes won." },
        ],
      },
    ];

    const normalized = normalizeProviderToolHistory({
      messages,
      providerExecutedOutcomeIds: new Set(["search-1", "search-2"]),
    });

    expect(normalized.messages).toEqual([
      {
        role: "assistant",
        content: [
          reasoning,
          { type: "text", text: "I'll look both up." },
          call("search-1"),
          call("search-2"),
          result("search-1"),
          result("search-2"),
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "The Knicks and the Hurricanes won." }],
      },
    ]);
    expect(normalized.outcomeEndsResponse).toBe(false);
  });

  it("keeps local tool calls next to their results around provider-owned results", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { query: "Current result" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
          {
            type: "tool-call",
            toolCallId: "read-1",
            toolName: "read_file",
            input: { filePath: "/workspace/a.ts" },
          },
          {
            type: "tool-call",
            toolCallId: "search-2",
            toolName: "web_search",
            input: { query: "Follow-up result" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "search-2",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read-1",
            toolName: "read_file",
            output: { type: "json", value: { content: "" } },
          },
        ],
      },
    ];

    const normalized = normalizeProviderToolHistory({
      messages,
      providerExecutedOutcomeIds: new Set(["search-1", "search-2"]),
    });

    expect(normalized.messages).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { query: "Current result" },
            providerExecuted: false,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-2",
            toolName: "web_search",
            input: { query: "Follow-up result" },
            providerExecuted: false,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "search-2",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "read-1",
            toolName: "read_file",
            input: { filePath: "/workspace/a.ts" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read-1",
            toolName: "read_file",
            output: { type: "json", value: { content: "" } },
          },
        ],
      },
    ]);
  });

  it("keeps direct Anthropic mixed provider search, signed reasoning, and local calls in one assistant message", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "srvtoolu_01",
            toolName: "web_search",
            input: { query: "tech news" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "srvtoolu_01",
            toolName: "web_search",
            output: {
              type: "json",
              value: [
                {
                  type: "web_search_result",
                  url: "https://example.com/news",
                  title: "Headline",
                  encryptedContent: "ENC_PAYLOAD",
                },
              ],
            },
          },
          {
            type: "reasoning",
            text: "Now count the words with python.",
            providerOptions: { anthropic: { signature: "sig_01" } },
          },
          {
            type: "tool-call",
            toolCallId: "toolu_01",
            toolName: "bash",
            input: { command: "python3 -c 'print(1)'" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "toolu_01",
            toolName: "bash",
            output: { type: "json", value: { stdout: "1\n" } },
          },
        ],
      },
    ];

    const normalized = normalizeProviderToolHistory({
      messages,
      profile: resolveModelProfile(
        new MockLanguageModelV3({ modelId: "claude-sonnet-5-5", provider: "anthropic.messages" }),
      ),
      providerExecutedOutcomeIds: new Set(["srvtoolu_01"]),
    });

    expect(normalized.messages).toEqual(messages);
    expect(awaitsProviderToolResult(normalized.messages)).toBe(false);
  });

  it("keeps Gateway Anthropic provider calls providerExecuted while preserving post-result assistant split", () => {
    const searchCall = {
      type: "tool-call",
      toolCallId: "srvtoolu_01",
      toolName: "web_search",
      input: { query: "tech news" },
      providerExecuted: true,
    } as const;
    const searchResult = {
      type: "tool-result",
      toolCallId: "srvtoolu_01",
      toolName: "web_search",
      output: {
        type: "json",
        value: [
          {
            type: "web_search_result",
            url: "https://example.com/news",
            title: "Headline",
            encryptedContent: "ENC_PAYLOAD",
          },
        ],
      },
    } as const;
    const reasoning = {
      type: "reasoning",
      text: "Check the deferred tool catalog.",
      providerOptions: { anthropic: { signature: "sig_01" } },
    } as const;
    const localCall = {
      type: "tool-call",
      toolCallId: "toolu_01",
      toolName: "eve__search",
      input: { query: "calendar" },
    } as const;
    const localResult: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "toolu_01",
          toolName: "eve__search",
          output: { type: "json", value: { tools: [] } },
        },
      ],
    };

    const normalized = normalizeProviderToolHistory({
      messages: [
        {
          role: "assistant",
          content: [searchCall, searchResult, reasoning, localCall],
        },
        localResult,
      ],
      profile: resolveModelProfile("anthropic/claude-opus-5.5"),
      providerExecutedOutcomeIds: new Set(["srvtoolu_01"]),
    });

    expect(normalized.messages).toEqual([
      { role: "assistant", content: [searchCall, searchResult] },
      { role: "assistant", content: [reasoning, localCall] },
      localResult,
    ]);
    expect(awaitsProviderToolResult(normalized.messages)).toBe(false);
  });

  it("keeps normalizing mixed provider and local calls for Gemini", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "search-1",
            toolName: "web_search",
            input: { query: "Current result" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "search-1",
            toolName: "web_search",
            output: { type: "json", value: { results: [] } },
          },
          {
            type: "tool-call",
            toolCallId: "todo-1",
            toolName: "todo",
            input: { todos: [] },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "todo-1",
            toolName: "todo",
            output: { type: "json", value: { todos: [] } },
          },
        ],
      },
    ];

    for (const profile of [
      resolveModelProfile("google/gemini-3-flash"),
      resolveModelProfile(
        new MockLanguageModelV3({ modelId: "gemini-3-flash", provider: "google.generative-ai" }),
      ),
    ]) {
      const normalized = normalizeProviderToolHistory({
        messages,
        profile,
        providerExecutedOutcomeIds: new Set(["search-1"]),
      });

      expect(normalized.messages.map((message) => message.role)).toEqual([
        "assistant",
        "tool",
        "assistant",
        "tool",
      ]);
      expect(normalized.messages[0]?.content).toEqual([
        expect.objectContaining({ providerExecuted: false, toolCallId: "search-1" }),
      ]);
    }
  });

  it("still tracks deferred provider calls across split trailing assistant messages", () => {
    const normalized = normalizeProviderToolHistory({
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "srvtoolu_code",
              toolName: "code_execution",
              input: { code: "run()" },
              providerExecuted: true,
            },
            {
              type: "tool-call",
              toolCallId: "srvtoolu_search",
              toolName: "web_search",
              input: { query: "docs" },
              providerExecuted: true,
            },
            {
              type: "tool-result",
              toolCallId: "srvtoolu_search",
              toolName: "web_search",
              output: { type: "json", value: [] },
            },
            {
              type: "tool-call",
              toolCallId: "toolu_local",
              toolName: "bash",
              input: { command: "ls" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "toolu_local",
              toolName: "bash",
              output: { type: "json", value: { stdout: "" } },
            },
          ],
        },
      ],
      profile: resolveModelProfile("anthropic/claude-opus-5.5"),
      providerExecutedOutcomeIds: new Set(["srvtoolu_search"]),
    });

    expect([...awaitedProviderToolCallIds(normalized.messages)]).toEqual(["srvtoolu_code"]);
    expect(awaitsProviderToolResult(normalized.messages)).toBe(true);
  });
});
