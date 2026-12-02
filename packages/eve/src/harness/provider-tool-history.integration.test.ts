// @linux-only: Anthropic provider tool replay
import { createAnthropic } from "@ai-sdk/anthropic";
import { jsonSchema, type LanguageModel } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createTestKernel } from "#internal/testing/kernel.js";
import type { HarnessSession, StepResult } from "#harness/types.js";

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

function sseResponse(events: readonly Readonly<Record<string, unknown>>[]): Response {
  const payload = events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function untilStopped(result: StepResult): Promise<StepResult> {
  for (let steps = 0; typeof result.next === "function" && steps < 5; steps += 1) {
    result = await result.next(result.session);
  }
  return result;
}

describe("Anthropic mixed provider and local tool replay", () => {
  it("replays web_search, signed thinking, and local bash in one assistant message to Anthropic", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const responses = [
      sseResponse([
        {
          type: "message_start",
          message: {
            id: "msg_01",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 100, output_tokens: 1 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "server_tool_use",
            id: "srvtoolu_01",
            name: "web_search",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"query":"tech news"}' },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_01",
            content: [
              {
                type: "web_search_result",
                url: "https://example.com/headline",
                title: "Today's Tech Headline",
                encrypted_content: "ENC_SECRET_CONTENT",
                page_age: "1 day ago",
              },
            ],
          },
        },
        { type: "content_block_stop", index: 1 },
        {
          type: "content_block_start",
          index: 2,
          content_block: { type: "thinking", thinking: "" },
        },
        {
          type: "content_block_delta",
          index: 2,
          delta: { type: "thinking_delta", thinking: "Count words in python." },
        },
        {
          type: "content_block_delta",
          index: 2,
          delta: { type: "signature_delta", signature: "sig_bound_01" },
        },
        { type: "content_block_stop", index: 2 },
        {
          type: "content_block_start",
          index: 3,
          content_block: {
            type: "tool_use",
            id: "toolu_bash_01",
            name: "bash",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: '{"command":"python3 -c print(3)"}' },
        },
        { type: "content_block_stop", index: 3 },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 40 },
        },
        { type: "message_stop" },
      ]),
      sseResponse([
        {
          type: "message_start",
          message: {
            id: "msg_02",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 200, output_tokens: 1 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "The headline has 3 words." },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 10 },
        },
        { type: "message_stop" },
      ]),
    ];

    const anthropic = createAnthropic({
      apiKey: "test-key",
      fetch: async (_url, init) => {
        requestBodies.push(JSON.parse(String(init?.body)));
        const next = responses.shift();
        if (next === undefined) throw new Error("Unexpected Anthropic request.");
        return next;
      },
    });
    const model = anthropic("claude-sonnet-5-5");

    const runStep = createTestKernel({
      agent: { model: { id: "anthropic/claude-sonnet-5-5" } },
      resolveModel: async (): Promise<LanguageModel> => model,
      tools: new Map([
        [
          "web_search",
          {
            behavior: { availability: [], handling: { kind: "provider-tool", provider: "native" } },
            description: "Search the web",
            inputSchema: jsonSchema({ type: "object" }),
            name: "web_search",
          },
        ],
        [
          "bash",
          {
            description: "Run bash",
            execute: async () => ({ stdout: "3\n" }),
            inputSchema: jsonSchema({
              type: "object",
              properties: { command: { type: "string" } },
            }),
            name: "bash",
          },
        ],
      ]),
    });

    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:anthropic-replay",
      history: [],
      sessionId: "anthropic-replay",
    };

    const finalResult = await untilStopped(
      await runStep(session, { message: "Search tech news and count words." }),
    );

    expect(finalResult.settledTurn?.isError).not.toBe(true);
    expect(requestBodies).toHaveLength(2);
    const secondMessages = requestBodies[1]!.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(secondMessages).toHaveLength(3);
    expect(secondMessages[1]!.role).toBe("assistant");
    expect(secondMessages[1]!.content).toEqual([
      {
        type: "server_tool_use",
        id: "srvtoolu_01",
        name: "web_search",
        input: { query: "tech news" },
      },
      {
        type: "web_search_tool_result",
        tool_use_id: "srvtoolu_01",
        content: [
          {
            type: "web_search_result",
            url: "https://example.com/headline",
            title: "Today's Tech Headline",
            encrypted_content: "ENC_SECRET_CONTENT",
            page_age: "1 day ago",
          },
        ],
      },
      {
        type: "thinking",
        thinking: "Count words in python.",
        signature: "sig_bound_01",
      },
      expect.objectContaining({
        type: "tool_use",
        id: "toolu_bash_01",
        name: "bash",
        input: { command: "python3 -c print(3)" },
      }),
    ]);
    expect(secondMessages[2]).toEqual({
      role: "user",
      content: [
        expect.objectContaining({
          type: "tool_result",
          tool_use_id: "toolu_bash_01",
        }),
      ],
    });
  });

  it("keeps Gateway Anthropic web_search providerExecuted and out of tool messages on replay", async () => {
    const usage = {
      inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 1, total: 1 },
      outputTokens: { reasoning: undefined, text: 1, total: 1 },
    };
    const streams: StreamPart[][] = [
      [
        {
          type: "tool-call",
          toolCallId: "srvtoolu_gw_01",
          toolName: "web_search",
          input: '{"query":"tech news"}',
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "srvtoolu_gw_01",
          toolName: "web_search",
          result: [
            {
              type: "web_search_result",
              url: "https://example.com/headline",
              title: "Headline",
              encryptedContent: "ENC_GW_CONTENT",
            },
          ],
        },
        { type: "reasoning-start", id: "r1" },
        { type: "reasoning-delta", id: "r1", delta: "Call local tool." },
        {
          type: "reasoning-end",
          id: "r1",
          providerMetadata: { anthropic: { signature: "sig_gw_01" } },
        },
        {
          type: "tool-call",
          toolCallId: "toolu_local_01",
          toolName: "bash",
          input: '{"command":"echo ok"}',
        },
        {
          type: "finish",
          finishReason: { raw: undefined, unified: "tool-calls" },
          usage,
        },
      ],
      [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Done." },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { raw: undefined, unified: "stop" },
          usage,
        },
      ],
    ];
    const model = new MockLanguageModelV4({
      modelId: "anthropic/claude-opus-5.5",
      provider: "gateway",
      doStream: async () => ({
        stream: convertArrayToReadableStream(streams.shift() ?? []),
      }),
    });

    const runStep = createTestKernel({
      agent: { model: { id: "anthropic/claude-opus-5.5" } },
      resolveModel: async (): Promise<LanguageModel> => model,
      tools: new Map([
        [
          "web_search",
          {
            behavior: { availability: [], handling: { kind: "provider-tool", provider: "native" } },
            description: "Search the web",
            inputSchema: jsonSchema({ type: "object" }),
            name: "web_search",
          },
        ],
        [
          "bash",
          {
            description: "Run bash",
            execute: async () => ({ stdout: "ok\n" }),
            inputSchema: jsonSchema({
              type: "object",
              properties: { command: { type: "string" } },
            }),
            name: "bash",
          },
        ],
      ]),
    });

    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:gateway-anthropic-replay",
      history: [],
      sessionId: "gateway-anthropic-replay",
    };

    await untilStopped(await runStep(session, { message: "Search and run bash." }));

    expect(model.doStreamCalls).toHaveLength(2);
    const secondPrompt = model.doStreamCalls[1]!.prompt;
    const toolMessages = secondPrompt.filter((message) => message.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]!.content).toEqual([
      expect.objectContaining({ toolCallId: "toolu_local_01", type: "tool-result" }),
    ]);
    const assistantParts = secondPrompt.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content) ? message.content : [],
    );
    expect(assistantParts).toEqual([
      expect.objectContaining({
        providerExecuted: true,
        toolCallId: "srvtoolu_gw_01",
        type: "tool-call",
      }),
      expect.objectContaining({
        toolCallId: "srvtoolu_gw_01",
        type: "tool-result",
      }),
      expect.objectContaining({
        providerOptions: { anthropic: { signature: "sig_gw_01" } },
        type: "reasoning",
      }),
      expect.objectContaining({
        toolCallId: "toolu_local_01",
        type: "tool-call",
      }),
    ]);
  });
});
