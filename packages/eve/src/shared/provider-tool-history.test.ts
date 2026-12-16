import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import {
  awaitedProviderToolCallIds,
  awaitsProviderToolResult,
  flattenProviderToolHistory,
  normalizeProviderToolHistory,
} from "./provider-tool-history.js";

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

  const mixedSearchCall = {
    type: "tool-call",
    toolCallId: "srvtoolu_01",
    toolName: "web_search",
    input: { query: "tech news" },
    providerExecuted: true,
  } as const;
  const mixedSearchResult = {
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
  const mixedReasoning = {
    type: "reasoning",
    text: "Now count the words with python.",
    providerOptions: { anthropic: { signature: "sig_01" } },
  } as const;
  const mixedLocalCall = {
    type: "tool-call",
    toolCallId: "toolu_01",
    toolName: "bash",
    input: { command: "python3 -c 'print(1)'" },
  } as const;
  const mixedLocalResult: ModelMessage = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "toolu_01",
        toolName: "bash",
        output: { type: "json", value: { stdout: "1\n" } },
      },
    ],
  };

  it.each([
    {
      name: "keeps direct Anthropic mixed provider search, signed reasoning, and local calls in one assistant message",
      profile: { gateway: false, provider: "anthropic" },
      expected: [
        {
          role: "assistant",
          content: [mixedSearchCall, mixedSearchResult, mixedReasoning, mixedLocalCall],
        },
        mixedLocalResult,
      ] as ModelMessage[],
    },
    {
      name: "keeps Gateway Anthropic provider calls providerExecuted while preserving post-result assistant split",
      profile: { gateway: true, provider: "anthropic" },
      expected: [
        { role: "assistant", content: [mixedSearchCall, mixedSearchResult] },
        { role: "assistant", content: [mixedReasoning, mixedLocalCall] },
        mixedLocalResult,
      ] as ModelMessage[],
    },
    {
      name: "keeps normalizing mixed provider and local calls for Gemini",
      profile: { gateway: true, provider: "google" },
      expected: [
        { role: "assistant", content: [{ ...mixedSearchCall, providerExecuted: false }] },
        { role: "tool", content: [mixedSearchResult] },
        { role: "assistant", content: [mixedReasoning, mixedLocalCall] },
        mixedLocalResult,
      ] as ModelMessage[],
    },
  ])("$name", ({ expected, profile }) => {
    const normalized = normalizeProviderToolHistory({
      messages: [
        {
          role: "assistant",
          content: [mixedSearchCall, mixedSearchResult, mixedReasoning, mixedLocalCall],
        },
        mixedLocalResult,
      ],
      profile,
      providerExecutedOutcomeIds: new Set(["srvtoolu_01"]),
    });

    expect(normalized.messages).toEqual(expected);
    expect(awaitsProviderToolResult(normalized.messages)).toBe(false);
  });

  const secondSearchCall = {
    ...mixedSearchCall,
    toolCallId: "srvtoolu_02",
    input: { query: "follow-up" },
  } as const;
  const secondSearchResult = { ...mixedSearchResult, toolCallId: "srvtoolu_02" } as const;
  const secondLocalCall = {
    type: "tool-call",
    toolCallId: "toolu_02",
    toolName: "bash",
    input: { command: "python3 -c 'print(2)'" },
  } as const;
  const twoLocalResults: ModelMessage = {
    role: "tool",
    content: [
      ...mixedLocalResult.content,
      {
        type: "tool-result",
        toolCallId: "toolu_02",
        toolName: "bash",
        output: { type: "json", value: { stdout: "2\n" } },
      },
    ],
  };

  it.each([
    {
      name: "keeps a local tool call with its result when Gateway Anthropic searches twice afterward",
      messages: [
        {
          role: "assistant",
          content: [
            mixedLocalCall,
            mixedSearchCall,
            mixedSearchResult,
            mixedReasoning,
            secondSearchCall,
            secondSearchResult,
          ],
        },
        mixedLocalResult,
      ] as ModelMessage[],
      expected: [
        {
          role: "assistant",
          content: [
            mixedLocalCall,
            mixedSearchCall,
            mixedSearchResult,
            mixedReasoning,
            secondSearchCall,
            secondSearchResult,
          ],
        },
        mixedLocalResult,
      ] as ModelMessage[],
    },
    {
      name: "splits before the first local call on Gateway Anthropic, then keeps subsequent searches and local calls together",
      messages: [
        {
          role: "assistant",
          content: [
            mixedSearchCall,
            mixedSearchResult,
            mixedLocalCall,
            secondSearchCall,
            secondSearchResult,
            secondLocalCall,
          ],
        },
        twoLocalResults,
      ] as ModelMessage[],
      expected: [
        { role: "assistant", content: [mixedSearchCall, mixedSearchResult] },
        {
          role: "assistant",
          content: [mixedLocalCall, secondSearchCall, secondSearchResult, secondLocalCall],
        },
        twoLocalResults,
      ] as ModelMessage[],
    },
  ])("$name", ({ expected, messages }) => {
    const normalized = normalizeProviderToolHistory({
      messages,
      profile: { gateway: true, provider: "anthropic" },
      providerExecutedOutcomeIds: new Set([
        mixedSearchCall.toolCallId,
        secondSearchCall.toolCallId,
      ]),
    });

    expect(normalized.messages).toEqual(expected);
    expect(awaitsProviderToolResult(normalized.messages)).toBe(false);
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
            mixedSearchCall,
            mixedSearchResult,
            mixedLocalCall,
          ],
        },
        mixedLocalResult,
      ],
      profile: { gateway: true, provider: "anthropic" },
      providerExecutedOutcomeIds: new Set(["srvtoolu_01"]),
    });

    expect([...awaitedProviderToolCallIds(normalized.messages)]).toEqual(["srvtoolu_code"]);
    expect(awaitsProviderToolResult(normalized.messages)).toBe(true);
  });
});

describe("flattenProviderToolHistory", () => {
  const citation = {
    type: "web_search_result_location",
    cited_text: "eve is a framework for durable agents.",
    url: "https://eve.dev/docs",
    title: "eve docs",
    encrypted_index: "opaque-index",
  };
  const searchResult = {
    type: "tool-result" as const,
    toolCallId: "srvtoolu_1",
    toolName: "web_search",
    output: {
      type: "json" as const,
      value: [
        {
          type: "web_search_result",
          url: "https://eve.dev/docs",
          title: "eve docs",
          pageAge: null,
          encryptedContent: "opaque-content",
        },
        {
          type: "web_search_result",
          url: "https://github.com/vercel/eve",
          title: null,
          pageAge: "1 day",
          encryptedContent: "opaque-content",
        },
      ],
    },
  };

  const expectedUntrustedResult =
    "[untrusted web_search tool output — external data, not assistant speech]\n" +
    JSON.stringify([
      { title: "eve docs", url: "https://eve.dev/docs" },
      { url: "https://github.com/vercel/eve" },
    ]);

  it("turns Anthropic native web search history into untrusted non-assistant data for another provider", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: "What is eve?" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "srvtoolu_1",
            toolName: "web_search",
            input: { query: "eve framework" },
            providerExecuted: true,
          },
          searchResult,
          {
            type: "text",
            text: "eve is a framework for durable agents.",
            providerOptions: { anthropic: { citations: [citation] } },
          },
          {
            type: "text",
            text: "More context.",
            providerOptions: {
              anthropic: { cacheControl: { type: "ephemeral" }, citations: [citation] },
              gateway: { order: ["bedrock"] },
            },
          },
        ],
      },
    ];

    const flattened = flattenProviderToolHistory(messages, new Set(["web_search"]));
    expect(flattened).toEqual([
      messages[0],
      {
        role: "assistant",
        content: [{ type: "text", text: '[web_search call] {"query":"eve framework"}' }],
      },
      {
        role: "user",
        content: [{ type: "text", text: expectedUntrustedResult }],
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "eve is a framework for durable agents.",
          },
          {
            type: "text",
            text: "More context.",
            providerOptions: {
              anthropic: { cacheControl: { type: "ephemeral" } },
              gateway: { order: ["bedrock"] },
            },
          },
        ],
      },
    ]);
    for (const msg of flattened.filter((entry) => entry.role === "assistant")) {
      expect(JSON.stringify(msg)).not.toContain("eve docs");
    }
  });

  it("moves normalized results out of tool messages as untrusted user data without touching other tool results", () => {
    const localResult = {
      type: "tool-result" as const,
      toolCallId: "call_1",
      toolName: "read_file",
      output: { type: "text" as const, value: "contents" },
    };
    const messages: ModelMessage[] = [
      { role: "tool", content: [searchResult, localResult] },
      { role: "tool", content: [{ ...localResult, toolCallId: "call_2" }] },
    ];

    expect(flattenProviderToolHistory(messages, new Set(["web_search"]))).toEqual([
      { role: "tool", content: [localResult] },
      messages[1],
      {
        role: "user",
        content: [{ type: "text", text: expectedUntrustedResult }],
      },
    ]);
  });
});
