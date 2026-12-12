import {
  AbstractChat,
  DefaultChatTransport,
  lastAssistantMessageIsCompleteWithApprovalResponses,
  parseJsonEventStream,
  readUIMessageStream,
  uiMessageChunkSchema,
  type ChatState,
  type ChatStatus,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createUIMessageRoute as createNextUIMessageRoute } from "#framework/adapters/next/runtime.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import type { FetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  createUIMessageHandler,
  toUIMessageStreamResponse,
  toUIMessages,
} from "#hosts/runtime/ui-message-stream.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function toFetch(handle: FetchHandler): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request
        ? input
        : new Request(
            typeof input === "string" && input.startsWith("/")
              ? `https://eve.local${input}`
              : input,
            init,
          );
    return await handle(request);
  }) as typeof globalThis.fetch;
}

async function parseResponseToChunksAndMessage(
  response: Response,
  previousMessage?: UIMessage,
): Promise<{
  readonly chunks: readonly UIMessageChunk[];
  readonly message: UIMessage | undefined;
  readonly rawText: string;
}> {
  const [streamForText, streamForParse] = response.body!.tee();
  const rawTextPromise = new Response(streamForText).text();

  const parsed = parseJsonEventStream({
    schema: uiMessageChunkSchema,
    stream: streamForParse,
  });

  const chunks: UIMessageChunk[] = [];
  const chunkStream = parsed.pipeThrough(
    new TransformStream({
      transform(item, controller) {
        if (!item.success) throw item.error;
        chunks.push(item.value);
        controller.enqueue(item.value);
      },
    }),
  );

  let latest: UIMessage | undefined;
  for await (const snapshot of readUIMessageStream({
    message: previousMessage,
    stream: chunkStream,
  })) {
    latest = snapshot;
  }

  return {
    chunks,
    message: latest,
    rawText: await rawTextPromise,
  };
}

async function collectChunkStream(
  stream: ReadableStream<UIMessageChunk>,
  previousMessage?: UIMessage,
): Promise<{
  readonly chunks: readonly UIMessageChunk[];
  readonly message: UIMessage | undefined;
}> {
  const chunks: UIMessageChunk[] = [];
  const teeStream = stream.pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        chunks.push(chunk);
        controller.enqueue(chunk);
      },
    }),
  );
  let latest: UIMessage | undefined;
  for await (const snapshot of readUIMessageStream({
    message: previousMessage,
    stream: teeStream,
  })) {
    latest = snapshot;
  }
  return { chunks, message: latest };
}

describe("UI Message Stream v1 adapter (useChat)", () => {
  it("projects streaming text, reasoning, tool calls, tool outputs, and tool errors into valid AI SDK UIMessageChunks", async () => {
    let modelStep = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelStep += 1;
        if (modelStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { id: "r-1", type: "reasoning-start" },
                { delta: "Need weather data first.", id: "r-1", type: "reasoning-delta" },
                { id: "r-1", type: "reasoning-end" },
                {
                  input: JSON.stringify({ city: "NYC" }),
                  toolCallId: "w-1",
                  toolName: "weather",
                  type: "tool-call",
                },
                {
                  finishReason: { raw: "tool_calls", unified: "tool-calls" },
                  type: "finish",
                  usage: {
                    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
                    outputTokens: { reasoning: 5, text: 5, total: 10 },
                  },
                },
              ],
            }),
          };
        }
        if (modelStep === 2) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  input: JSON.stringify({ key: "bad" }),
                  toolCallId: "f-1",
                  toolName: "failing_tool",
                  type: "tool-call",
                },
                {
                  finishReason: { raw: "tool_calls", unified: "tool-calls" },
                  type: "finish",
                  usage: {
                    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
                    outputTokens: { reasoning: 0, text: 5, total: 5 },
                  },
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { id: "t-3", type: "text-start" },
              { delta: "NYC is sunny ", id: "t-3", type: "text-delta" },
              {
                delta: "at 72F, and failing_tool returned an error.",
                id: "t-3",
                type: "text-delta",
              },
              { id: "t-3", type: "text-end" },
              {
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
                  outputTokens: { reasoning: 0, text: 10, total: 10 },
                },
              },
            ],
          }),
        };
      },
    });

    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Look up weather and report cleanly.",
        model,
        modelContextWindowTokens: 128_000,
        tools: {
          failing_tool: defineTool({
            description: "Always fails.",
            execute: async (): Promise<{ readonly ok: boolean }> => {
              throw new Error("Upstream quota exceeded");
            },
            inputSchema: z.object({ key: z.string() }),
          }),
          weather: defineTool({
            description: "Fetch weather.",
            execute: async ({ city }) => ({ city, tempF: 72 }),
            inputSchema: z.object({ city: z.string() }),
          }),
        },
      }),
      sessions: memory(),
    });

    try {
      const delivery = await runtime.session("ui-stream-1").send("Weather in NYC?");
      const response = toUIMessageStreamResponse(delivery);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-accel-buffering")).toBe("no");
      expect(response.headers.get("x-eve-session-id")).toBe("ui-stream-1");

      const { chunks, message, rawText } = await parseResponseToChunksAndMessage(response);

      expect(rawText.trimEnd().endsWith("data: [DONE]")).toBe(true);
      expect(chunks[0]?.type).toBe("start");
      expect(chunks.some((c) => c.type === "start-step")).toBe(true);
      expect(chunks.some((c) => c.type === "reasoning-start")).toBe(true);
      expect(chunks.some((c) => c.type === "reasoning-delta")).toBe(true);
      expect(chunks.some((c) => c.type === "reasoning-end")).toBe(true);
      expect(chunks.some((c) => c.type === "text-start")).toBe(true);
      expect(chunks.some((c) => c.type === "text-delta")).toBe(true);
      expect(chunks.some((c) => c.type === "text-end")).toBe(true);
      expect(chunks.some((c) => c.type === "tool-input-available")).toBe(true);
      expect(chunks.some((c) => c.type === "tool-output-available")).toBe(true);
      expect(chunks.some((c) => c.type === "tool-output-error")).toBe(true);
      expect(chunks.some((c) => c.type === "finish-step")).toBe(true);
      expect(chunks.at(-1)?.type).toBe("finish");

      expect(message).toBeDefined();
      const reasoningPart = message!.parts.find((p) => p.type === "reasoning") as
        | { readonly text: string; readonly type: "reasoning" }
        | undefined;
      expect(reasoningPart?.text).toBe("Need weather data first.");
      const weatherPart = message!.parts.find(
        (p) => p.type === "tool-weather" && "toolCallId" in p && p.toolCallId === "w-1",
      );
      expect(weatherPart).toMatchObject({
        input: { city: "NYC" },
        output: { city: "NYC", tempF: 72 },
        state: "output-available",
        toolCallId: "w-1",
      });

      const failedPart = message!.parts.find(
        (p) => p.type === "tool-failing_tool" && "toolCallId" in p && p.toolCallId === "f-1",
      );
      expect(failedPart).toMatchObject({
        state: "output-error",
        toolCallId: "f-1",
      });
      expect((failedPart as { readonly errorText?: string }).errorText).toContain(
        "Upstream quota exceeded",
      );

      const finalText = message!.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join(" ");
      expect(finalText).toContain("NYC is sunny at 72F");
    } finally {
      await runtime.close();
    }
  });

  it("handles tool-approval-request pause, approval resume, and denial via createUIMessageHandler", async () => {
    let deployRuns = 0;
    const makeRuntime = () =>
      createRuntime({
        agent: defineAgent({
          instructions: "Deploy when approved.",
          model: createScriptedModel([
            {
              toolCall: { id: "dep-1", input: { target: "prod" }, name: "deploy" },
            },
            "Deployment finished.",
          ]).model,
          modelContextWindowTokens: 128_000,
          tools: {
            deploy: defineTool({
              approval: () => "user-approval",
              description: "Deploy target.",
              execute: async ({ target }) => {
                deployRuns += 1;
                return { deployed: target };
              },
              inputSchema: z.object({ target: z.string() }),
            }),
          },
        }),
        sessions: memory(),
      });

    const rtApprove = makeRuntime();
    try {
      const route = createUIMessageHandler(rtApprove, { public: true });
      const transport = new DefaultChatTransport({
        api: "https://eve.local/api/chat",
        fetch: toFetch(route),
      });

      const userMessage: UIMessage = {
        id: "u-1",
        parts: [{ text: "Deploy prod", type: "text" }],
        role: "user",
      };

      const stream1 = await transport.sendMessages({
        abortSignal: undefined,
        chatId: "chat-approve-1",
        messageId: undefined,
        messages: [userMessage],
        trigger: "submit-message",
      });
      const turn1 = await collectChunkStream(stream1);
      expect(deployRuns).toBe(0);
      expect(turn1.chunks.some((c) => c.type === "tool-approval-request")).toBe(true);

      const pendingPart = turn1.message!.parts.find(
        (p) => p.type === "tool-deploy" && "toolCallId" in p && p.toolCallId === "dep-1",
      ) as {
        readonly approval?: { readonly id: string };
        readonly state: string;
        readonly toolCallId: string;
      };
      expect(pendingPart.state).toBe("approval-requested");
      expect(pendingPart.approval?.id).toBeTruthy();

      const pausedReconnect = await transport.reconnectToStream({ chatId: "chat-approve-1" });
      expect(pausedReconnect).toBeNull();

      const respondedAssistant: UIMessage = {
        ...turn1.message!,
        parts: turn1.message!.parts.map((part) =>
          part.type === "tool-deploy" &&
          "toolCallId" in part &&
          part.toolCallId === "dep-1" &&
          part.state === "approval-requested"
            ? {
                ...part,
                approval: {
                  approved: true,
                  id: pendingPart.approval!.id,
                },
                state: "approval-responded" as const,
              }
            : part,
        ),
      };

      const stream2 = await transport.sendMessages({
        abortSignal: undefined,
        chatId: "chat-approve-1",
        messageId: respondedAssistant.id,
        messages: [userMessage, respondedAssistant],
        trigger: "submit-message",
      });
      const turn2 = await collectChunkStream(stream2, respondedAssistant);
      expect(deployRuns).toBe(1);

      const completedPart = turn2.message!.parts.find(
        (p) => p.type === "tool-deploy" && "toolCallId" in p && p.toolCallId === "dep-1",
      );
      expect(completedPart).toMatchObject({
        output: { deployed: "prod" },
        state: "output-available",
      });
      const text = turn2
        .message!.parts.filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");
      expect(text).toContain("Deployment finished.");
    } finally {
      await rtApprove.close();
    }

    deployRuns = 0;
    const rtDeny = makeRuntime();
    try {
      const route = createUIMessageHandler(rtDeny, { public: true });
      const transport = new DefaultChatTransport({
        api: "https://eve.local/api/chat",
        fetch: toFetch(route),
      });

      const userMessage: UIMessage = {
        id: "u-deny",
        parts: [{ text: "Deploy prod", type: "text" }],
        role: "user",
      };

      const turn1 = await collectChunkStream(
        await transport.sendMessages({
          abortSignal: undefined,
          chatId: "chat-deny-1",
          messageId: undefined,
          messages: [userMessage],
          trigger: "submit-message",
        }),
      );
      const pendingPart = turn1.message!.parts.find(
        (p) => p.type === "tool-deploy" && "toolCallId" in p && p.toolCallId === "dep-1",
      ) as { readonly approval: { readonly id: string } };

      const deniedAssistant: UIMessage = {
        ...turn1.message!,
        parts: turn1.message!.parts.map((part) =>
          part.type === "tool-deploy" &&
          "toolCallId" in part &&
          part.toolCallId === "dep-1" &&
          part.state === "approval-requested"
            ? {
                ...part,
                approval: {
                  approved: false,
                  id: pendingPart.approval.id,
                  reason: "Not during freeze",
                },
                state: "approval-responded" as const,
              }
            : part,
        ),
      };

      const turn2 = await collectChunkStream(
        await transport.sendMessages({
          abortSignal: undefined,
          chatId: "chat-deny-1",
          messageId: deniedAssistant.id,
          messages: [userMessage, deniedAssistant],
          trigger: "submit-message",
        }),
        deniedAssistant,
      );
      expect(deployRuns).toBe(0);
      expect(turn2.chunks.some((c) => c.type === "tool-output-denied")).toBe(true);
      const deniedPart = turn2.message!.parts.find(
        (p) => p.type === "tool-deploy" && "toolCallId" in p && p.toolCallId === "dep-1",
      );
      expect(deniedPart).toMatchObject({ state: "output-denied" });
    } finally {
      await rtDeny.close();
    }
  });

  it("supports GET resumable stream reconnect while a turn is in flight and returns 204 when idle", async () => {
    let releaseTool!: () => void;
    let toolStarted!: () => void;
    const toolStartedPromise = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });

    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Run long job.",
        model: createScriptedModel([
          {
            toolCall: { id: "job-1", input: { task: "reindex" }, name: "slow_job" },
          },
          "Reindex complete.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          slow_job: defineTool({
            description: "Slow background job.",
            execute: async ({ task }) => {
              toolStarted();
              await toolGate;
              return { done: task };
            },
            inputSchema: z.object({ task: z.string() }),
          }),
        },
      }),
      sessions: memory(),
    });

    try {
      const route = createUIMessageHandler(runtime, { public: true });
      const transport = new DefaultChatTransport({
        api: "https://eve.local/api/chat",
        fetch: toFetch(route),
      });

      expect(await transport.reconnectToStream({ chatId: "chat-resume-1" })).toBeNull();

      const disconnect = new AbortController();
      const postPromise = route(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "chat-resume-1",
            messages: [
              { id: "m-1", parts: [{ text: "Start reindex", type: "text" }], role: "user" },
            ],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
          signal: disconnect.signal,
        }),
      );

      await toolStartedPromise;
      const postRes = await postPromise;
      await postRes.body?.cancel();
      disconnect.abort();

      const resumedStream = await transport.reconnectToStream({ chatId: "chat-resume-1" });
      expect(resumedStream).not.toBeNull();

      const collectPromise = collectChunkStream(resumedStream!);
      releaseTool();
      const resumed = await collectPromise;

      const jobPart = resumed.message!.parts.find(
        (p) => p.type === "tool-slow_job" && "toolCallId" in p && p.toolCallId === "job-1",
      );
      expect(jobPart).toMatchObject({
        input: { task: "reindex" },
        output: { done: "reindex" },
        state: "output-available",
      });
      const text = resumed
        .message!.parts.filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");
      expect(text).toContain("Reindex complete.");

      expect(await transport.reconnectToStream({ chatId: "chat-resume-1" })).toBeNull();
    } finally {
      await runtime.close();
    }
  });

  it("enforces fail-closed auth (401/403) and works through eve/next createUIMessageHandler", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["Authorized hello."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });

    try {
      expect(() => createUIMessageHandler(runtime, {} as never)).toThrow(/fail-closed/);
      expect(() =>
        createUIMessageHandler(runtime, { authorize: () => ({ id: "alice" }) } as never),
      ).toThrow(/canAccessSession/);

      const { GET, POST } = createNextUIMessageRoute(runtime, {
        authorize: (req) => {
          const auth = req.headers.get("authorization");
          return auth === "Bearer alice" ? { id: "alice" } : null;
        },
        canAccessSession: (sessionId, caller) => sessionId.startsWith(`${caller.id}:`),
      });

      const unauthPost = await POST(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "alice:1",
            messages: [{ id: "m1", parts: [{ text: "Hi", type: "text" }], role: "user" }],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(unauthPost.status).toBe(401);

      const unauthGet = await GET(new Request("https://eve.local/api/chat/alice:1/stream"));
      expect(unauthGet.status).toBe(401);

      const forbiddenPost = await POST(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "bob:1",
            messages: [{ id: "m1", parts: [{ text: "Hi", type: "text" }], role: "user" }],
          }),
          headers: { authorization: "Bearer alice", "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(forbiddenPost.status).toBe(403);

      const forbiddenGet = await GET(
        new Request("https://eve.local/api/chat/bob:1/stream", {
          headers: { authorization: "Bearer alice" },
        }),
      );
      expect(forbiddenGet.status).toBe(403);

      const okPost = await POST(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "alice:1",
            messages: [{ id: "m1", parts: [{ text: "Hi", type: "text" }], role: "user" }],
          }),
          headers: { authorization: "Bearer alice", "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(okPost.status).toBe(200);
      const parsed = await parseResponseToChunksAndMessage(okPost);
      const text = parsed
        .message!.parts.filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");
      expect(text).toBe("Authorized hello.");

      const okGetIdle = await GET(
        new Request("https://eve.local/api/chat?id=alice:1", {
          headers: { authorization: "Bearer alice" },
        }),
      );
      expect(okGetIdle.status).toBe(204);
    } finally {
      await runtime.close();
    }
  });

  it("preserves stable assistant messageId and replays full pre-approval content on GET reconnect in ai@7 Chat", async () => {
    let toolStarted!: () => void;
    const toolStartedPromise = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });

    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Prepare then deploy.",
        model: createScriptedModel([
          { toolCall: { id: "prep-1", input: { check: "sha" }, name: "prepare" } },
          { toolCall: { id: "deploy-1", input: { env: "prod" }, name: "deploy" } },
          "Deployment finished cleanly.",
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy release.",
            execute: async ({ env }) => {
              toolStarted();
              await toolGate;
              return { deployed: env };
            },
            inputSchema: z.object({ env: z.string() }),
          }),
          prepare: defineTool({
            description: "Prepare release.",
            execute: async ({ check }) => ({ ready: check }),
            inputSchema: z.object({ check: z.string() }),
          }),
        },
      }),
      sessions: memory(),
    });

    try {
      const route = createUIMessageHandler(runtime, { public: true });
      const getReconnectChunks: UIMessageChunk[] = [];
      let inspectDone: Promise<void> = Promise.resolve();
      const transport = new DefaultChatTransport({
        api: "https://eve.local/api/chat",
        fetch: toFetch(async (req, ctx) => {
          const res = await route(req, ctx);
          if (req.method === "GET" && res.body !== null) {
            const [forChat, forInspect] = res.body.tee();
            inspectDone = (async () => {
              const parsed = parseJsonEventStream({
                schema: uiMessageChunkSchema,
                stream: forInspect,
              });
              const reader = parsed.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value.success) getReconnectChunks.push(value.value);
              }
            })();
            return new Response(forChat, { headers: res.headers, status: res.status });
          }
          return res;
        }),
      });

      const state: ChatState<UIMessage> = {
        error: undefined,
        messages: [],
        popMessage() {
          state.messages = state.messages.slice(0, -1);
        },
        pushMessage(message) {
          state.messages = [...state.messages, message];
        },
        replaceMessage(index, message) {
          state.messages = state.messages.map((m, i) => (i === index ? message : m));
        },
        snapshot<T>(thing: T): T {
          return structuredClone(thing);
        },
        status: "ready" as ChatStatus,
      };

      class TestChat extends AbstractChat<UIMessage> {
        constructor() {
          super({ id: "chat-approval-reconnect", state, transport });
        }
      }

      const chat = new TestChat();
      await chat.sendMessage({ text: "Deploy prod" });

      const initialAssistants = chat.messages.filter((m) => m.role === "assistant");
      expect(initialAssistants).toHaveLength(1);
      const originalAssistant = initialAssistants[0]!;
      const approvalPart = originalAssistant.parts.find(
        (p) => p.type === "tool-deploy" && "state" in p && p.state === "approval-requested",
      ) as { readonly approval: { readonly id: string } } | undefined;
      expect(approvalPart?.approval.id).toBeDefined();

      const approveDisconnect = new AbortController();
      const approvePost = route(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "chat-approval-reconnect",
            messages: [
              ...chat.messages.slice(0, -1),
              {
                ...originalAssistant,
                parts: originalAssistant.parts.map((part) =>
                  part.type === "tool-deploy"
                    ? {
                        ...part,
                        approval: { approved: true, id: approvalPart!.approval.id },
                        state: "approval-responded",
                      }
                    : part,
                ),
              },
            ],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
          signal: approveDisconnect.signal,
        }),
      );
      await toolStartedPromise;
      const approveRes = await approvePost;
      await approveRes.body?.cancel();
      approveDisconnect.abort();

      const resuming = chat.resumeStream();
      releaseTool();
      await resuming;
      await inspectDone;

      const finishChunks = getReconnectChunks.filter(
        (c): c is Extract<UIMessageChunk, { type: "finish" }> => c.type === "finish",
      );
      expect(finishChunks).toHaveLength(1);
      expect(finishChunks[0]?.finishReason).toBe("stop");

      const finalAssistants = chat.messages.filter((m) => m.role === "assistant");
      expect(finalAssistants).toHaveLength(1);
      expect(finalAssistants[0]!.id).toBe(originalAssistant.id);
      const prepPart = finalAssistants[0]!.parts.find(
        (p) => p.type === "tool-prepare" && "toolCallId" in p && p.toolCallId === "prep-1",
      );
      expect(prepPart).toMatchObject({
        output: { ready: "sha" },
        state: "output-available",
      });
      const allText = finalAssistants[0]!.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join(" ");
      expect(allText).toContain("Deployment finished cleanly.");
      const deployPart = finalAssistants[0]!.parts.find(
        (p) => p.type === "tool-deploy" && "toolCallId" in p && p.toolCallId === "deploy-1",
      );
      expect(deployPart).toMatchObject({
        output: { deployed: "prod" },
        state: "output-available",
      });
    } finally {
      await runtime.close();
    }
  });

  it("hydrates settled history, tools, pending approval, and pending ask_question via toUIMessages(snapshot)", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Look up weather then deploy when asked.",
        model: createScriptedModel([
          { toolCall: { id: "w-1", input: { city: "NYC" }, name: "weather" } },
          "NYC is sunny.",
          { toolCall: { id: "d-1", input: { env: "prod" }, name: "deploy" } },
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy app.",
            execute: async ({ env }) => ({ deployed: env }),
            inputSchema: z.object({ env: z.string() }),
          }),
          weather: defineTool({
            description: "Get weather.",
            execute: async ({ city }) => ({ city, tempF: 72 }),
            inputSchema: z.object({ city: z.string() }),
          }),
        },
      }),
      sessions: memory(),
    });

    try {
      const session = runtime.session("chat-hydrate-1");
      const t1 = await (await session.send("Weather in NYC?")).result();
      expect(t1.status).toBe("completed");
      const t2 = await (await session.send("Deploy prod now")).result();
      expect(t2.status).toBe("awaiting-input");

      const hydrated = toUIMessages(await session.snapshot());
      expect(hydrated).toHaveLength(4);
      expect(hydrated[0]).toMatchObject({
        parts: [{ text: "Weather in NYC?", type: "text" }],
        role: "user",
      });
      expect(hydrated[1]!.role).toBe("assistant");
      expect(hydrated[1]!.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            input: { city: "NYC" },
            output: { city: "NYC", tempF: 72 },
            state: "output-available",
            toolCallId: "w-1",
            type: "tool-weather",
          }),
          expect.objectContaining({ text: "NYC is sunny.", type: "text" }),
        ]),
      );
      expect(hydrated[2]).toMatchObject({
        parts: [{ text: "Deploy prod now", type: "text" }],
        role: "user",
      });
      expect(hydrated[3]!.role).toBe("assistant");
      expect(hydrated[3]!.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            approval: expect.objectContaining({ id: t2.interactions[0]!.interactionId }),
            input: { env: "prod" },
            state: "approval-requested",
            toolCallId: "d-1",
            type: "tool-deploy",
          }),
        ]),
      );

      const state: ChatState<UIMessage> = {
        error: undefined,
        messages: hydrated,
        popMessage() {
          state.messages = state.messages.slice(0, -1);
        },
        pushMessage(message) {
          state.messages = [...state.messages, message];
        },
        replaceMessage(index, message) {
          state.messages = state.messages.map((m, i) => (i === index ? message : m));
        },
        snapshot<T>(thing: T): T {
          return structuredClone(thing);
        },
        status: "ready" as ChatStatus,
      };
      class HydratedChat extends AbstractChat<UIMessage> {
        constructor() {
          super({ id: "chat-hydrate-1", state });
        }
      }
      const chat = new HydratedChat();
      expect(chat.messages).toHaveLength(4);
      expect(chat.messages[3]!.id).toBe(hydrated[3]!.id);
    } finally {
      await runtime.close();
    }
  });

  it("suppresses multi-chunk reasoning when sendReasoning is false and hydrates multi-delta in-flight events without kind", async () => {
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { id: "r1", type: "reasoning-start" },
            { delta: "Secret ", id: "r1", type: "reasoning-delta" },
            { delta: "thought", id: "r1", type: "reasoning-delta" },
            { id: "r1", type: "reasoning-end" },
            { id: "t1", type: "text-start" },
            { delta: "Visible ", id: "t1", type: "text-delta" },
            { delta: "answer.", id: "t1", type: "text-delta" },
            { id: "t1", type: "text-end" },
            {
              finishReason: { raw: "stop", unified: "stop" },
              type: "finish",
              usage: {
                inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
                outputTokens: { reasoning: 2, text: 2, total: 4 },
              },
            },
          ],
        }),
      }),
    });
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Think then answer.",
        model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    try {
      const route = createUIMessageHandler(runtime, { public: true, sendReasoning: false });
      const res = await route(
        new Request("https://app.test/api/chat", {
          body: JSON.stringify({
            id: "chat-no-reasoning",
            messages: [{ id: "u1", parts: [{ text: "Hi", type: "text" }], role: "user" }],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(res.status).toBe(200);
      const { chunks } = await parseResponseToChunksAndMessage(res);
      const textOut = chunks
        .filter(
          (c): c is Extract<UIMessageChunk, { type: "text-delta" }> => c.type === "text-delta",
        )
        .map((c) => c.delta)
        .join("");
      expect(textOut).toBe("Visible answer.");
      expect(chunks.some((c) => c.type.startsWith("reasoning"))).toBe(false);

      const inFlightHydrated = toUIMessages([
        {
          data: { deliveryId: "d-1", parts: [{ kind: "text", text: "Hi" }], turnId: "turn_0" },
          meta: { at: "2026-12-10T00:00:00.000Z", position: { index: 0, line: 0 } },
          scope: { turnId: "turn_0" },
          type: "delivery.consumed",
        },
        {
          data: { delta: "Hel", kind: "text", partId: "p1" },
          meta: { at: "2026-12-10T00:00:00.000Z", position: { index: 0, line: 1 } },
          scope: { turnId: "turn_0" },
          type: "content.delta",
        },
        {
          data: { delta: "lo world", partId: "p1" },
          meta: { at: "2026-12-10T00:00:00.000Z", position: { index: 0, line: 2 } },
          scope: { turnId: "turn_0" },
          type: "content.delta",
        },
      ]);
      expect(inFlightHydrated[1]?.parts).toEqual([
        { state: "streaming", text: "Hello world", type: "text" },
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("streams and hydrates data.emitted (with id upsert), honors context.settled clear/rewind, attaches modelId/usage metadata, and keeps hidden calls suppressed on approval resume", async () => {
    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Emit progress data, call hidden gated tool, then reply.",
        model: createScriptedModel([
          {
            toolCall: { id: "c-emit", input: {}, name: "emit_progress" },
            usage: { inputTokens: 40, outputTokens: 15 },
          },
          {
            text: "First turn complete.",
            usage: { inputTokens: 60, outputTokens: 25 },
          },
          {
            text: "Fresh after clear.",
            usage: { inputTokens: 12, outputTokens: 8 },
          },
          {
            toolCall: { id: "c-hidden", input: {}, name: "hidden_gated" },
            usage: { inputTokens: 20, outputTokens: 10 },
          },
          {
            text: "Hidden approved cleanly.",
            usage: { inputTokens: 10, outputTokens: 5 },
          },
        ]).model,
        modelContextWindowTokens: 128_000,
        tools: {
          emit_progress: defineTool({
            description: "Emits durable data events.",
            execute: async (_in, ctx) => {
              ctx.emitData("progress", { pct: 25, step: "loading" }, { id: "job-1" });
              ctx.emitData("progress", { pct: 100, step: "ready" }, { id: "job-1" });
              ctx.emitData("note", { tag: "done" });
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          hidden_gated: defineTool({
            approval: () => "user-approval",
            description: "Hidden tool requiring approval.",
            execute: async () => ({ secret: "internal" }),
            inputSchema: z.object({}),
            label: false,
          }),
        },
      }),
      sessions: memory(),
    });

    try {
      const handler = createUIMessageHandler(runtime, { public: true });
      const transport = new DefaultChatTransport({
        api: "https://app.test/api/chat",
        fetch: toFetch(handler),
      });
      const state: ChatState<UIMessage> = {
        error: undefined,
        messages: [],
        popMessage() {
          state.messages = state.messages.slice(0, -1);
        },
        pushMessage(message) {
          state.messages = [...state.messages, message];
        },
        replaceMessage(index, message) {
          state.messages = state.messages.map((m, i) => (i === index ? message : m));
        },
        snapshot<T>(thing: T): T {
          return structuredClone(thing);
        },
        status: "ready" as ChatStatus,
      };
      class DataMetaChat extends AbstractChat<UIMessage> {
        constructor() {
          super({ id: "chat-data-meta", state, transport });
        }
      }
      const chat = new DataMetaChat();
      await chat.sendMessage({ text: "Run job" });

      expect(chat.messages).toHaveLength(2);
      const streamedAssistant = chat.messages[1]!;
      const streamedDataParts = streamedAssistant.parts.filter(
        (p) => p.type === "data-progress" || p.type === "data-note",
      );
      expect(streamedDataParts).toEqual([
        { data: { pct: 100, step: "ready" }, id: "job-1", type: "data-progress" },
        { data: { tag: "done" }, type: "data-note" },
      ]);
      expect(streamedAssistant.metadata).toMatchObject({
        modelId: expect.any(String),
        usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      });

      const hydrated: UIMessage[] = toUIMessages(
        await runtime.session("chat-data-meta").snapshot(),
      );
      expect(hydrated).toHaveLength(2);
      const hydratedDataParts = hydrated[1]!.parts.filter(
        (p) => p.type === "data-progress" || p.type === "data-note",
      );
      expect(hydratedDataParts).toEqual([
        { data: { pct: 100, step: "ready" }, id: "job-1", type: "data-progress" },
        { data: { tag: "done" }, type: "data-note" },
      ]);
      expect(hydrated[1]!.metadata).toMatchObject({
        modelId: expect.any(String),
        usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
      });

      await (await runtime.session("chat-data-meta").clear()).result();
      expect(toUIMessages(await runtime.session("chat-data-meta").snapshot())).toEqual([]);

      await (await runtime.session("chat-data-meta").send("After clear")).result();
      const postClear = toUIMessages(await runtime.session("chat-data-meta").snapshot());
      expect(postClear).toHaveLength(2);
      expect(postClear[0]!.role).toBe("user");
      expect(postClear[1]!.parts).toEqual([
        { state: "done", text: "Fresh after clear.", type: "text" },
      ]);

      const rewound = toUIMessages([
        ...(await runtime.session("chat-data-meta").snapshot()).events,
        {
          data: {
            changeId: "chg-rewind",
            kind: "rewind",
            outcome: "completed",
            selects: { turnId: "turn_0" },
          },
          meta: { at: "2026-12-10T00:00:01.000Z", position: { index: 0, line: 999 } },
          type: "context.settled",
        },
      ]);
      expect(rewound).toEqual([]);

      const hiddenPost = await handler(
        new Request("https://app.test/api/chat", {
          body: JSON.stringify({
            id: "chat-data-meta",
            messages: [
              { id: "u-hidden", parts: [{ text: "Run hidden", type: "text" }], role: "user" },
            ],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(hiddenPost.status).toBe(200);
      await parseResponseToChunksAndMessage(hiddenPost);
      const snapHidden = await runtime.session("chat-data-meta").snapshot();
      const approvalId = snapHidden.pending[0]!.interactionId;

      const resumeHidden = await handler(
        new Request("https://app.test/api/chat", {
          body: JSON.stringify({
            answers: [{ interactionId: approvalId, optionId: "approve" }],
            id: "chat-data-meta",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(resumeHidden.status).toBe(200);
      const { chunks: resumedChunks } = await parseResponseToChunksAndMessage(resumeHidden);
      expect(
        resumedChunks.some(
          (c) =>
            c.type === "tool-input-available" ||
            c.type === "tool-output-available" ||
            c.type === "tool-output-error",
        ),
      ).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("suppresses unannounced reasoning deltas on GET reconnect when sendReasoning is false", async ({
    signal,
  }) => {
    const { promise: gate, resolve: emitRest } = Promise.withResolvers<void>();
    const releaseOnAbort = () => emitRest();
    signal.addEventListener("abort", releaseOnAbort, { once: true });

    const streamingModel = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ id: "r-1", type: "reasoning-start" });
            controller.enqueue({ delta: "SECRET-STEP-1 ", id: "r-1", type: "reasoning-delta" });
            await gate;
            controller.enqueue({ delta: "SECRET-STEP-2", id: "r-1", type: "reasoning-delta" });
            controller.enqueue({ id: "r-1", type: "reasoning-end" });
            controller.enqueue({ id: "t-1", type: "text-start" });
            controller.enqueue({ delta: "Visible answer.", id: "t-1", type: "text-delta" });
            controller.enqueue({ id: "t-1", type: "text-end" });
            controller.enqueue({
              finishReason: { raw: "stop", unified: "stop" },
              type: "finish",
              usage: {
                inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
                outputTokens: { reasoning: 4, text: 3, total: 7 },
              },
            });
            controller.close();
          },
        }),
      }),
    });

    const runtime = createRuntime({
      agent: defineAgent({
        instructions: "Think privately then answer.",
        model: streamingModel,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    const handler = createUIMessageHandler(runtime, {
      public: true,
      sendReasoning: false,
    });

    try {
      const sessionId = "chat-reason-reconnect";
      const posted = await handler(
        new Request("https://app.test/api/chat", {
          body: JSON.stringify({
            id: sessionId,
            messages: [
              { id: "u-1", parts: [{ text: "Solve privately", type: "text" }], role: "user" },
            ],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
          signal,
        }),
      );
      expect(posted.status).toBe(200);
      const postParsed = parseResponseToChunksAndMessage(posted);
      void postParsed.catch(() => {});

      let sawReasoning = false;
      for await (const event of runtime.session(sessionId).stream({ follow: true, signal })) {
        if (event.type === "content.delta" && event.data.delta.includes("SECRET-STEP-1")) {
          sawReasoning = true;
          break;
        }
        if (event.type === "turn.settled" || event.type === "session.ended") break;
      }
      expect(sawReasoning).toBe(true);

      const reconnectRes = await handler(
        new Request(`https://app.test/api/chat?id=${sessionId}`, { method: "GET", signal }),
      );
      expect(reconnectRes.status).toBe(200);
      const reconnectRead = parseResponseToChunksAndMessage(reconnectRes);

      emitRest();
      const [post, reconnectParsed] = await Promise.all([postParsed, reconnectRead]);

      const serializedReconnect = JSON.stringify(reconnectParsed.chunks);
      expect(serializedReconnect).not.toContain("SECRET-STEP-1");
      expect(serializedReconnect).not.toContain("SECRET-STEP-2");
      expect(serializedReconnect).toContain("Visible answer.");
      expect(JSON.stringify(post.chunks)).not.toContain("SECRET-STEP");
    } finally {
      emitRest();
      signal.removeEventListener("abort", releaseOnAbort);
      await runtime.close();
    }
  });

  it("excludes completed reply text from abandoned model runs in toUIMessages()", () => {
    const meta = (line: number) => ({
      at: "2026-12-10T00:00:00.000Z",
      position: { index: 0, line },
      sessionId: "sess-abandoned",
      v: 27 as const,
    });
    const hydrated = toUIMessages([
      {
        data: { cause: { deliveryId: "del-1" }, follows: null, turnId: "turn-1" },
        meta: meta(0),
        type: "turn.started",
      },
      {
        data: {
          deliveryId: "del-1",
          parts: [{ kind: "text", text: "Hi" }],
          turnId: "turn-1",
        },
        meta: meta(1),
        type: "delivery.consumed",
      },
      {
        data: { owner: { turnId: "turn-1" }, runId: "run-abandoned" },
        meta: meta(2),
        scope: { runId: "run-abandoned", turnId: "turn-1" },
        type: "model.requested",
      },
      {
        data: {
          kind: "text",
          partId: "part-discarded",
          phase: "final",
          runId: "run-abandoned",
          value: "Discarded draft reply.",
        },
        meta: meta(3),
        scope: { runId: "run-abandoned", turnId: "turn-1" },
        type: "content.completed",
      },
      {
        data: { outcome: "abandoned", runId: "run-abandoned" },
        meta: meta(4),
        scope: { runId: "run-abandoned", turnId: "turn-1" },
        type: "model.settled",
      },
      {
        data: { owner: { turnId: "turn-1" }, runId: "run-final" },
        meta: meta(5),
        scope: { runId: "run-final", turnId: "turn-1" },
        type: "model.requested",
      },
      {
        data: {
          kind: "text",
          partId: "part-final",
          phase: "final",
          runId: "run-final",
          value: "Replacement final reply.",
        },
        meta: meta(6),
        scope: { runId: "run-final", turnId: "turn-1" },
        type: "content.completed",
      },
      {
        data: { outcome: "completed", runId: "run-final" },
        meta: meta(7),
        scope: { runId: "run-final", turnId: "turn-1" },
        type: "model.settled",
      },
      {
        data: { outcome: "completed", turnId: "turn-1" },
        meta: meta(8),
        type: "turn.settled",
      },
    ]);

    expect(hydrated).toHaveLength(2);
    expect(hydrated[1]?.role).toBe("assistant");
    expect(hydrated[1]?.parts).toEqual([
      { state: "done", text: "Replacement final reply.", type: "text" },
    ]);
  });

  it("emits preliminary outputs when an approval POST resumes an async-generator tool", async () => {
    const rt = createRuntime({
      agent: defineAgent({
        model: createScriptedModel([
          {
            toolCall: { id: "call-gen-approve", input: { step: "deploy" }, name: "stream_deploy" },
          },
          "Deployment complete.",
        ]).model,
        name: "ui-async-gen-approval",
        tools: {
          stream_deploy: defineTool({
            approval: () => "user-approval",
            description: "Streams deployment steps after approval.",
            async *execute() {
              yield { phase: "building", pct: 50 };
              yield { phase: "uploading", pct: 90 };
              yield { phase: "done", pct: 100 };
            },
            inputSchema: z.object({ step: z.string() }),
          }),
        },
      }),
      sessions: memory(),
    });
    const route = createUIMessageHandler(rt, { public: true });
    try {
      const firstRes = await route(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "chat-gen-approve",
            messages: [{ id: "u-1", parts: [{ text: "Deploy now", type: "text" }], role: "user" }],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      const firstParsed = await parseResponseToChunksAndMessage(firstRes);
      const approvalReq = firstParsed.chunks.find((c) => c.type === "tool-approval-request") as
        | { readonly approvalId: string; readonly toolCallId: string }
        | undefined;
      expect(approvalReq?.approvalId).toBeDefined();

      const approveRes = await route(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "chat-gen-approve",
            messages: [
              { id: "u-1", parts: [{ text: "Deploy now", type: "text" }], role: "user" },
              {
                id: "a-1",
                parts: [
                  {
                    approval: { approved: true, id: approvalReq!.approvalId },
                    input: { step: "deploy" },
                    state: "approval-responded",
                    toolCallId: approvalReq!.toolCallId,
                    type: "tool-stream_deploy",
                  },
                ],
                role: "assistant",
              },
            ],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      const approveParsed = await parseResponseToChunksAndMessage(approveRes);
      const prelimOutputs = approveParsed.chunks.filter(
        (c) =>
          c.type === "tool-output-available" &&
          c.toolCallId === "call-gen-approve" &&
          c.preliminary === true,
      );
      expect(prelimOutputs).toEqual([
        {
          output: { pct: 50, phase: "building" },
          preliminary: true,
          toolCallId: "call-gen-approve",
          type: "tool-output-available",
        },
        {
          output: { pct: 90, phase: "uploading" },
          preliminary: true,
          toolCallId: "call-gen-approve",
          type: "tool-output-available",
        },
        {
          output: { pct: 100, phase: "done" },
          preliminary: true,
          toolCallId: "call-gen-approve",
          type: "tool-output-available",
        },
      ]);
      const finalOutput = approveParsed.chunks.find(
        (c) =>
          c.type === "tool-output-available" &&
          c.toolCallId === "call-gen-approve" &&
          c.preliminary !== true,
      );
      expect(finalOutput).toEqual({
        output: { pct: 100, phase: "done" },
        toolCallId: "call-gen-approve",
        type: "tool-output-available",
      });
    } finally {
      await rt.close();
    }
  });

  it("respects downstream response backpressure and does not eagerly drain unread session events", async () => {
    let pulled = 0;
    const totalEvents = 50;
    async function* slowConsumerSource(): AsyncGenerator<SessionStreamEvent> {
      for (let i = 0; i < totalEvents; i += 1) {
        pulled += 1;
        yield {
          data: {
            delta: `chunk-${i} `,
            kind: "text",
            partId: "part-bp",
          },
          meta: {
            at: "2026-12-11T00:00:00.000Z",
            endOfLine: true,
            position: { index: 0, line: i },
          },
          scope: { runId: "run-bp", turnId: "turn-bp" },
          type: "content.delta",
        };
      }
    }

    const response = toUIMessageStreamResponse(slowConsumerSource());
    await new Promise((r) => setTimeout(r, 40));
    expect(pulled).toBeLessThanOrEqual(2);

    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(pulled).toBeLessThan(10);

    await reader.cancel();
  });

  it("displays guarded child tool name and input arguments for delegated subagent approvals in streaming and hydration", async () => {
    const executedDeletes: unknown[] = [];
    const rt = createRuntime({
      agent: defineAgent({
        model: createScriptedModel([
          {
            toolCall: {
              id: "call-parent-delegate",
              input: { prompt: "Clean up stale items", target: "ops" },
              name: "agent",
            },
          },
          "All child operations finished.",
        ]).model,
        modelContextWindowTokens: 128_000,
        subagents: {
          ops: {
            description: "Operations subagent.",
            model: createScriptedModel([
              {
                toolCalls: [
                  {
                    id: "call-child-delete-1",
                    input: { force: true, target: "prod-db-primary" },
                    name: "delete_database",
                  },
                  {
                    id: "call-child-delete-2",
                    input: { force: false, target: "prod-db-replica" },
                    name: "delete_database",
                  },
                ],
              },
              "Child finished both deletes.",
            ]).model,
            modelContextWindowTokens: 128_000,
            tools: {
              delete_database: defineTool({
                approval: () => "user-approval",
                description: "Deletes a database.",
                execute: async (input) => {
                  executedDeletes.push(input);
                  return { deleted: input.target };
                },
                inputSchema: z.object({ force: z.boolean(), target: z.string() }),
              }),
            },
          },
        },
      }),
      sessions: memory(),
    });
    const route = createUIMessageHandler(rt, { public: true });

    try {
      const firstRes = await route(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "chat-delegated-approvals",
            messages: [{ id: "u1", parts: [{ text: "Run cleanup", type: "text" }], role: "user" }],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(firstRes.status).toBe(200);
      const firstParsed = await parseResponseToChunksAndMessage(firstRes);

      const childInputs = firstParsed.chunks.filter(
        (c): c is Extract<(typeof firstParsed.chunks)[number], { type: "tool-input-available" }> =>
          c.type === "tool-input-available" && c.toolName === "delete_database",
      );
      const approvalRequests = firstParsed.chunks.filter(
        (c): c is Extract<(typeof firstParsed.chunks)[number], { type: "tool-approval-request" }> =>
          c.type === "tool-approval-request",
      );
      expect(childInputs).toHaveLength(2);
      expect(approvalRequests).toHaveLength(2);
      expect(childInputs.map((c) => c.input)).toEqual([
        { force: true, target: "prod-db-primary" },
        { force: false, target: "prod-db-replica" },
      ]);
      expect(new Set(approvalRequests.map((c) => c.toolCallId)).size).toBe(2);
      for (let i = 0; i < 2; i += 1) {
        expect(approvalRequests[i]?.toolCallId).toBe(childInputs[i]?.toolCallId);
        expect(approvalRequests[i]?.toolCallId).not.toBe("call-parent-delegate");
      }

      const snap = await rt.session("chat-delegated-approvals").snapshot();
      const hydrated = toUIMessages(snap);
      const assistant = hydrated.find((m) => m.role === "assistant")!;
      const hydratedDeleteParts = assistant.parts.filter(
        (p) => p.type === "tool-delete_database",
      ) as Array<{
        readonly approval?: { readonly id: string };
        readonly input: unknown;
        readonly state: string;
        readonly toolCallId: string;
      }>;
      expect(hydratedDeleteParts).toHaveLength(2);
      expect(hydratedDeleteParts.map((p) => p.input)).toEqual([
        { force: true, target: "prod-db-primary" },
        { force: false, target: "prod-db-replica" },
      ]);
      expect(hydratedDeleteParts.every((p) => p.state === "approval-requested")).toBe(true);
      expect(hydratedDeleteParts.map((p) => p.approval?.id)).toEqual(
        approvalRequests.map((r) => r.approvalId),
      );

      const hydratedApproved = [
        ...hydrated.slice(0, -1),
        {
          ...assistant,
          parts: assistant.parts.map((part) =>
            part.type === "tool-delete_database" && "approval" in part && part.approval
              ? {
                  ...part,
                  approval: { approved: true, id: part.approval.id },
                  state: "approval-responded" as const,
                }
              : part,
          ),
        },
      ];
      const hydratedOneApproved = [
        ...hydrated.slice(0, -1),
        {
          ...assistant,
          parts: assistant.parts.map((part) =>
            part.type === "tool-delete_database" &&
            "approval" in part &&
            part.approval !== undefined &&
            part.approval.id === approvalRequests[0]?.approvalId
              ? {
                  ...part,
                  approval: { approved: true, id: part.approval.id },
                  state: "approval-responded" as const,
                }
              : part,
          ),
        },
      ];
      const asUIMessages = (msgs: readonly unknown[]): UIMessage[] =>
        JSON.parse(JSON.stringify(msgs)) as UIMessage[];
      expect(
        lastAssistantMessageIsCompleteWithApprovalResponses({
          messages: asUIMessages(hydrated),
        }),
      ).toBe(false);
      expect(
        lastAssistantMessageIsCompleteWithApprovalResponses({
          messages: asUIMessages(hydratedOneApproved),
        }),
      ).toBe(false);
      expect(
        lastAssistantMessageIsCompleteWithApprovalResponses({
          messages: asUIMessages(hydratedApproved),
        }),
      ).toBe(true);

      const streamedMsg = firstParsed.message!;
      const streamedApproved: UIMessage = {
        ...streamedMsg,
        parts: streamedMsg.parts.map((part) =>
          part.type === "tool-delete_database" && "approval" in part && part.approval
            ? {
                ...part,
                approval: { approved: true, id: part.approval.id },
                state: "approval-responded",
              }
            : part,
        ) as UIMessage["parts"],
      };
      expect(
        lastAssistantMessageIsCompleteWithApprovalResponses({ messages: [streamedApproved] }),
      ).toBe(true);

      const approveRes = await route(
        new Request("https://eve.local/api/chat", {
          body: JSON.stringify({
            id: "chat-delegated-approvals",
            messages: hydratedApproved,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(approveRes.status).toBe(200);
      await parseResponseToChunksAndMessage(approveRes);
      expect(executedDeletes).toEqual([
        { force: true, target: "prod-db-primary" },
        { force: false, target: "prod-db-replica" },
      ]);
    } finally {
      await rt.close();
    }
  });
});
