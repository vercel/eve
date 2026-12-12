import { generateText, jsonSchema, stepCountIs, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { FINAL_REPLY_TASK_SYSTEM_BLOCK, TASK_SYSTEM_BLOCK } from "#execution/tasks/render.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import { renderPendingApprovalsInstruction } from "#harness/hitl/approval-prompt.js";

describe("mockModel", () => {
  it("keeps a session's call ids unique, and each session's scripted ids its own", async () => {
    const model = mockModel({
      respond: () => ({ toolCalls: [{ id: "stage", name: "stage_deploy" }] }),
    });
    const callIdIn = (sessionId: string) => {
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, sessionId);
      return contextStorage.run(ctx, async () => {
        const result = await generateText({ model, prompt: "Stage the deploy." });
        return result.toolCalls[0]?.toolCallId;
      });
    };

    expect(await callIdIn("session-a")).toBe("stage");
    expect(await callIdIn("session-b")).toBe("stage");
    expect(await callIdIn("session-a")).toBe("stage#2");
  });

  it("returns a deterministic default response", async () => {
    const result = await generateText({
      model: mockModel(),
      prompt: "Hello",
    });

    expect(result.text).toBe("Mock response");
    expect(result.response.modelId).toBe("model");
    expect(result.usage.inputTokens).toBe(2);
    expect(result.usage.outputTokens).toBe(4);
  });

  it("accepts a static response and streams it", async () => {
    const result = streamText({
      model: mockModel("Always the same"),
      prompt: "Hello",
    });

    await expect(result.text).resolves.toBe("Always the same");
  });

  it("gives responders a normalized prompt and supports identity and usage overrides", async () => {
    const requests: MockModelRequest[] = [];
    const model = mockModel({
      modelId: "scripted",
      provider: "test-provider",
      respond(request) {
        requests.push(request);
        return {
          text: `${request.userMessageCount}:${request.lastUserMessage}`,
          usage: { inputTokens: 10, outputTokens: 20 },
        };
      },
    });

    const result = await generateText({
      messages: [
        { content: "First", role: "user" },
        { content: "Previous", role: "assistant" },
        { content: "Second", role: "user" },
      ],
      model,
    });

    expect(result.text).toBe("2:Second");
    expect(result.response.modelId).toBe("scripted");
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.outputTokens).toBe(20);
    expect(requests).toEqual([
      expect.objectContaining({
        lastUserMessage: "Second",
        messages: [
          { role: "user", text: "First" },
          { role: "assistant", text: "Previous" },
          { role: "user", text: "Second" },
        ],
        userMessageCount: 2,
        userMessages: ["First", "Second"],
      }),
    ]);
  });

  it("keeps framework scaffolding out of authored user messages", async () => {
    const requests: MockModelRequest[] = [];
    const tasks = "[Tasks]\n<tasks>\n</tasks>";
    const notice = renderPendingApprovalsInstruction([
      {
        call: { callId: "call-1", input: {}, toolName: "gate" },
        interactionId: "approval-1",
        request: { kind: "approval", prompt: "Approve gate?" },
      },
    ])!;
    const result = await generateText({
      messages: [
        { content: "Run the mixed approval flow.", role: "user" },
        { content: tasks, role: "user" },
        { content: TASK_SYSTEM_BLOCK, role: "user" },
        { content: FINAL_REPLY_TASK_SYSTEM_BLOCK, role: "user" },
        { content: notice, role: "user" },
      ],
      model: mockModel((request) => {
        requests.push(request);
        return request.lastUserMessage ?? "missing";
      }),
    });

    expect(result.text).toBe("Run the mixed approval flow.");
    expect(requests[0]).toMatchObject({
      lastUserMessage: "Run the mixed approval flow.",
      messages: [
        { role: "user", text: "Run the mixed approval flow." },
        { role: "user", text: tasks },
        { role: "user", text: TASK_SYSTEM_BLOCK },
        { role: "user", text: FINAL_REPLY_TASK_SYSTEM_BLOCK },
        { role: "user", text: notice },
      ],
      userMessageCount: 1,
      userMessages: ["Run the mixed approval flow."],
    });
  });

  it("supports deterministic tool-call loops", async () => {
    const execute = vi.fn(async ({ city }: { city: string }) => ({ city, condition: "sunny" }));
    const requests: MockModelRequest[] = [];
    const model = mockModel((request) => {
      requests.push(request);

      if (request.toolResults.length === 0) {
        return {
          toolCalls: [{ input: { city: "Brooklyn" }, name: "get_weather" }],
        };
      }

      return `Weather: ${JSON.stringify(request.toolResults[0]!.output)}`;
    });

    const result = await generateText({
      model,
      prompt: "What is the weather?",
      stopWhen: stepCountIs(2),
      tools: {
        get_weather: tool({
          description: "Get the weather for a city.",
          execute,
          inputSchema: jsonSchema({
            additionalProperties: false,
            properties: { city: { type: "string" } },
            required: ["city"],
            type: "object",
          }),
        }),
      },
    });

    expect(execute).toHaveBeenCalledExactlyOnceWith({ city: "Brooklyn" }, expect.any(Object));
    expect(result.text).toBe('Weather: {"city":"Brooklyn","condition":"sunny"}');
    expect(requests[0]!.tools).toEqual([
      expect.objectContaining({
        description: "Get the weather for a city.",
        name: "get_weather",
      }),
    ]);
    expect(requests[1]!.toolResults).toEqual([
      expect.objectContaining({
        isError: false,
        name: "get_weather",
        output: { city: "Brooklyn", condition: "sunny" },
      }),
    ]);
  });

  it("preserves eve file content parts in streamed mock requests", async () => {
    const requests: MockModelRequest[] = [];
    const content = [
      { type: "text" as const, text: "Rendered stripes:" },
      {
        type: "file" as const,
        data: { type: "data" as const, data: "iVBORw0KGgo=" },
        filename: "stripes.png",
        mediaType: "image/png",
      },
    ];
    const result = streamText({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "render-1", toolName: "render-stripes", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "render-1",
              toolName: "render-stripes",
              output: { type: "content", value: content },
            },
          ],
        },
      ],
      model: mockModel((request) => {
        requests.push(request);
        return "Received the image.";
      }),
    });

    await expect(result.text).resolves.toBe("Received the image.");
    expect(requests[0]!.toolResults[0]!.output).toEqual(content);
  });

  it("gives responders tool-result files in the tagged file shape", async () => {
    const png = Buffer.from("\x89PNG\r\n\x1a\n", "latin1").toString("base64");
    const requests: MockModelRequest[] = [];
    const model = mockModel((request) => {
      requests.push(request);
      return request.toolResults.length === 0 ? { toolCalls: [{ name: "screenshot" }] } : "Seen.";
    });

    await generateText({
      model,
      prompt: "Take a screenshot.",
      stopWhen: stepCountIs(2),
      tools: {
        screenshot: tool({
          execute: async () => ({ png }),
          inputSchema: jsonSchema({ type: "object" }),
          toModelOutput: ({ output }) => ({
            type: "content",
            value: [
              { text: "Screenshot:", type: "text" },
              { data: { data: output.png, type: "data" }, mediaType: "image/png", type: "file" },
            ],
          }),
        }),
      },
    });

    expect(requests[1]!.toolResults[0]!.output).toEqual([
      { text: "Screenshot:", type: "text" },
      expect.objectContaining({
        data: { data: png, type: "data" },
        mediaType: "image/png",
        type: "file",
      }),
    ]);
  });

  it("streams a delayed response part by part, with tool inputs ahead of their calls", async () => {
    vi.useFakeTimers();
    try {
      const model = mockModel({
        respond: () => ({
          delay: { betweenPartsMs: 100, firstChunkMs: 300 },
          text: "Looking that up.",
          toolCalls: [
            { id: "a", input: { q: "alpha" }, name: "lookup" },
            { id: "b", input: { q: "beta" }, name: "lookup" },
          ],
        }),
      });
      const parts: { type: string; at: number }[] = [];
      const start = Date.now();
      const done = (async () => {
        const { stream } = await model.doStream({
          prompt: [{ content: [{ text: "Hi", type: "text" }], role: "user" }],
        });
        const reader = stream.getReader();
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          parts.push({ at: Date.now() - start, type: value.type });
        }
      })();
      await vi.advanceTimersByTimeAsync(1_000);
      await done;

      const at = (type: string) =>
        parts.filter((part) => part.type === type).map((part) => part.at);
      expect(at("text-start")).toEqual([300]);
      expect(at("tool-input-start")).toEqual([400, 500]);
      expect(at("tool-call")).toEqual([400, 500]);
      expect(parts.map((part) => part.type).slice(-5)).toEqual([
        "tool-input-start",
        "tool-input-delta",
        "tool-input-end",
        "tool-call",
        "finish",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams an undelayed response at once, without tool-input parts", async () => {
    const model = mockModel({ respond: () => ({ toolCalls: [{ id: "a", name: "lookup" }] }) });
    const { stream } = await model.doStream({
      prompt: [{ content: [{ text: "Hi", type: "text" }], role: "user" }],
    });
    const types: string[] = [];
    for await (const part of stream) types.push(part.type);
    expect(types).not.toContain("tool-input-start");
    expect(types).toContain("tool-call");
  });

  it("waits out a delay in generateText too, and stops when aborted", async () => {
    vi.useFakeTimers();
    try {
      const model = mockModel({ respond: () => ({ delay: { firstChunkMs: 200 }, text: "Done." }) });
      let settled = false;
      const result = generateText({ model, prompt: "Hi" }).then((r) => ((settled = true), r));
      await vi.advanceTimersByTimeAsync(150);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect((await result).text).toBe("Done.");

      const controller = new AbortController();
      const aborted = generateText({
        abortSignal: controller.signal,
        maxRetries: 0,
        model,
        prompt: "Hi",
      });
      controller.abort(new Error("stop"));
      await expect(aborted).rejects.toThrow("stop");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects empty advanced responses", async () => {
    await expect(
      generateText({
        model: mockModel(() => ({})),
        prompt: "Hello",
      }),
    ).rejects.toThrow(/must return text or at least one item/);
  });
});
