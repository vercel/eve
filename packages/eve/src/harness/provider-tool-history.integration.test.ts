// @linux-only: Anthropic provider tool replay
import { createAnthropic } from "@ai-sdk/anthropic";
import { jsonSchema, type LanguageModel } from "ai";
import { describe, expect, it } from "vitest";

import { createTestKernel } from "#internal/testing/kernel.js";
import type { HarnessSession, StepFn, StepResult } from "#harness/types.js";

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

async function untilStopped(runStep: StepFn, result: StepResult): Promise<StepResult> {
  for (let steps = 0; result.outcome.kind === "continue" && steps < 5; steps += 1) {
    result = await runStep(result.session);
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
      runStep,
      await runStep(session, { message: "Search tech news and count words." }),
    );

    expect(finalResult.outcome).toMatchObject({ kind: "settled" });
    expect(finalResult.outcome).not.toMatchObject({ turn: { isError: true } });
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
});
