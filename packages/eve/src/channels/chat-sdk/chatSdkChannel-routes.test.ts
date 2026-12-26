import { describe, expect, it, vi } from "vitest";

import { buildAdapterContext } from "#channel/adapter-context.js";
import { INACTIVE_REQUEST_NOTICE } from "#channel/inactive-prompt.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type {
  Adapter,
  AdapterPostableMessage,
  ChatInstance,
  EphemeralMessage,
  FetchResult,
  FormattedContent,
  RawMessage,
  StateAdapter,
  StreamChunk,
  StreamOptions,
  ThreadInfo,
  WebhookOptions,
} from "chat";
import { Message, parseMarkdown } from "chat";
import { captureLogRecords } from "#testing/log-records.js";
import {
  callChannelEvent,
  channelEvent,
  compiledChannel,
  stubSessionAccessor,
} from "#testing/mocks/mock-channel-calls.js";
import { mockChannelContext } from "#testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { encodeChatSdkFileRef } from "#attachments/chat-sdk-file-ref.js";
import { chatSdkChannel, type ChatSdkChannelState } from "#channels/chat-sdk/index.js";

const THREAD_ID = "test:C01:1700000000.000001";
const CHANNEL_ID = "test:C01";
const PRESS = { actionId: "eve_input:request-1:approve", kind: "action", value: "approve" };
const THREAD: NonNullable<ChatSdkChannelState["thread"]> = {
  _type: "chat:Thread",
  adapterName: "test",
  channelId: CHANNEL_ID,
  id: THREAD_ID,
  isDM: false,
};

async function firePress(channel: unknown, sendError?: Error): Promise<Response> {
  if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
  const post = channel.routes.find(
    (route) => route.method === "POST" && route.path === "/eve/v1/test",
  );
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected POST /eve/v1/test.");
  const send = vi.fn().mockResolvedValue({ id: "session-1" });
  if (sendError) send.mockRejectedValue(sendError);
  const waitUntil = vi.fn();
  const response = await post.handler(
    new Request("https://example.com/eve/v1/test", {
      body: JSON.stringify(PRESS),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    {
      ...mockAgentRouteArgs(),
      ...mockChannelContext<ChatSdkChannelState>(send),
      attachSession: vi.fn() as never,
      params: {},
      requestIp: null,
      to: vi.fn() as never,
      waitUntil,
    },
  );
  let drained = 0;
  while (drained < waitUntil.mock.calls.length) {
    const pending = waitUntil.mock.calls.slice(drained).map(([task]) => task as Promise<unknown>);
    drained = waitUntil.mock.calls.length;
    await Promise.allSettled(pending);
  }
  return response;
}

describe("chatSdkChannel pressing a button no session can take", () => {
  async function pressWith(adapter: TestAdapter & Adapter, error: Error) {
    const ephemerals: Array<{ message: AdapterPostableMessage; userId: string }> = [];
    adapter.postEphemeral = async (threadId, userId, posted) => {
      ephemerals.push({ message: posted, userId });
      return { id: "e1", raw: {}, threadId, usedFallback: false };
    };
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      concurrency: "concurrent",
      logger: "warn",
      state: memoryState(),
      userName: "bot",
    });
    const response = await firePress(bridge.channel, error);
    expect(response.status).toBe(200);
    return ephemerals;
  }

  it("retires the pressed card and tells only the presser", async () => {
    const adapter = testAdapter();

    const ephemerals = await pressWith(adapter, new SessionNotActiveError());

    expect(adapter.edited).toMatchObject([
      {
        message: {
          card: { type: "card", children: [{ type: "text", content: "No longer active" }] },
          fallbackText: "No longer active",
        },
        messageId: "message-1",
        threadId: THREAD_ID,
      },
    ]);
    expect(ephemerals).toEqual([
      { message: { markdown: INACTIVE_REQUEST_NOTICE }, userId: author().userId },
    ]);
  });

  it("still tells the presser when the adapter can't edit", async () => {
    const adapter = testAdapter();
    adapter.editError = new NotImplementedError("editMessage");

    const ephemerals = await pressWith(adapter, new SessionNotActiveError());

    expect(adapter.edited).toEqual([]);
    expect(ephemerals).toHaveLength(1);
  });

  it.each([
    ["authorization", { resolveInputAuth: () => Promise.reject(new Error("auth down")) }],
    ["delivery", {}, new Error("network down")],
  ] as const)(
    "lets Chat SDK see a failed %s and leaves the card live",
    async (_, config, sendError?: Error) => {
      const adapter = testAdapter();
      adapter.postEphemeral = vi.fn();
      const bridge = chatSdkChannel({
        adapters: { test: adapter },
        concurrency: "concurrent",
        logger: "warn",
        state: memoryState(),
        userName: "bot",
        ...config,
      });
      const later = vi.fn();
      bridge.bot.onAction(later);

      await expect(firePress(bridge.channel, sendError)).rejects.toThrow(
        sendError?.message ?? "auth down",
      );

      expect(later).not.toHaveBeenCalled();
      expect(adapter.edited).toEqual([]);
      expect(adapter.postEphemeral).not.toHaveBeenCalled();
    },
  );
});

describe("chatSdkChannel typed answers", () => {
  it("keeps the delivery's context when a reply answers a pending card", async () => {
    const bridge = chatSdkChannel({
      adapters: { test: testAdapter() },
      logger: "warn",
      state: memoryState(),
      userName: "bot",
    });
    if (!isCompiledChannel(bridge.channel)) throw new Error("Expected a compiled channel.");
    const state: Pick<ChatSdkChannelState, "pendingInputCards"> = {
      pendingInputCards: {
        "message-1": {
          requests: [
            {
              interactionId: "request-1",
              request: { kind: "question", options: [{ id: "approve", label: "Approve" }] },
            } as never,
          ],
          resolved: {},
        },
      },
    };

    const delivered = await bridge.channel.adapter.deliver?.(
      {
        context: ["Alice pasted the release notes."],
        state: { inputAnswer: { messageId: "message-1", optionId: "approve" } },
      },
      { session: { auth: { current: null } }, state } as never,
    );

    expect(delivered).toMatchObject({
      answers: [{ interactionId: "request-1", optionId: "approve" }],
      context: ["Alice pasted the release notes."],
    });
  });
});

describe("chatSdkChannel pressed card buttons", () => {
  it("resolves a pressed button's key against the card it was posted on", async () => {
    const bridge = chatSdkChannel({
      adapters: { test: testAdapter() },
      logger: "warn",
      state: memoryState(),
      userName: "bot",
    });
    if (!isCompiledChannel(bridge.channel)) throw new Error("Expected a compiled channel.");
    const interactionId = "e216a297-6d46-43dc-9274-d84e9c0e8371";
    const state: Pick<ChatSdkChannelState, "pendingInputCards"> = {
      pendingInputCards: {
        "message-1": {
          requests: [
            {
              interactionId,
              request: {
                kind: "approval",
                options: [
                  { id: "approve", label: "Approve" },
                  { id: "deny", label: "Deny" },
                ],
              },
            } as never,
          ],
          resolved: {},
        },
      },
    };

    const delivered = await bridge.channel.adapter.deliver?.(
      { answers: [{ interactionId: "chat_sdk_card:0.1:message-1", optionId: "0.1" }] },
      { session: { auth: { current: null } }, state } as never,
    );

    expect(delivered).toMatchObject({ answers: [{ interactionId, optionId: "deny" }] });
  });
});

describe("chatSdkChannel completing a streamed reply", () => {
  function streamingReply(streamingEditIntervalMs = 0) {
    const adapter = testAdapter();
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      logger: "warn",
      state: memoryState(),
      streamingEditIntervalMs,
      userName: "bot",
    });
    const compiled = compiledChannel<ChatSdkChannelState>(bridge.channel);
    function open(state: ChatSdkChannelState) {
      const channel = { ...compiled.adapter, state };
      const ctx = buildAdapterContext(channel, stubSessionAccessor());
      return {
        channel,
        async delta(delta: string, first = false) {
          await callChannelEvent(
            channel,
            channelEvent("content.delta", {
              delta,
              partId: "part-1",
              ...(first && { kind: "text" }),
            }),
            ctx,
          );
        },
        async complete(phase: "narration" | "reply" = "reply") {
          await callChannelEvent(
            channel,
            channelEvent("content.completed", {
              kind: "text",
              partId: "part-1",
              phase,
              runId: "run-1",
              value: "Hello",
            }),
            ctx,
          );
        },
      };
    }
    const state: ChatSdkChannelState = {
      thread: {
        _type: "chat:Thread",
        adapterName: "test",
        channelId: CHANNEL_ID,
        id: THREAD_ID,
        isDM: false,
      },
    };
    return { adapter, open, state, ...open(state) };
  }

  it("keeps the shown text across JSON restore and skips an unchanged final edit", async () => {
    const reply = streamingReply();
    await reply.delta("Hel", true);
    const restored = reply.open(JSON.parse(JSON.stringify(reply.state)));
    await restored.delta("lo");
    const completed = reply.open(JSON.parse(JSON.stringify(restored.channel.state)));
    await completed.complete();

    expect(reply.adapter.posted).toEqual([{ message: { markdown: "Hel" }, threadId: THREAD_ID }]);
    expect(reply.adapter.edited).toEqual([
      { message: { markdown: "Hello" }, messageId: "posted-1", threadId: THREAD_ID },
    ]);
    expect(completed.channel.state.anchorMessageId).toBeNull();
  });

  it("finishes a throttled reply with one edit to the full text", async () => {
    const reply = streamingReply(60_000);
    await reply.delta("Hel", true);
    await reply.delta("lo");
    expect(reply.adapter.edited).toEqual([]);
    await reply.complete();

    expect(reply.adapter.posted).toHaveLength(1);
    expect(reply.adapter.edited).toEqual([
      { message: { markdown: "Hello" }, messageId: "posted-1", threadId: THREAD_ID },
    ]);
  });

  it.each(["network", "final-not-implemented", "stream-not-implemented"])(
    "reports %s without reposting the reply, and tells the model once",
    async (failure) => {
      const logs = captureLogRecords();
      const reply = streamingReply();
      await reply.delta("Hel", true);
      reply.adapter.editError =
        failure === "network"
          ? new Error("Network error calling editMessage")
          : new NotImplementedError("editMessage");
      if (failure === "stream-not-implemented") await reply.delta("lo");
      await reply.complete();

      const errorId = reply.state.undeliveredReplyErrorId;
      expect(errorId).toEqual(expect.any(String));
      expect(reply.adapter.posted).toEqual([
        { message: { markdown: "Hel" }, threadId: THREAD_ID },
        {
          message: `I finished, but couldn't deliver my answer in this chat (error id \`${errorId}\`). Please ask me to resend it.`,
          threadId: THREAD_ID,
        },
      ]);
      expect(logs.records).toContainEqual(
        expect.objectContaining({
          fields: expect.objectContaining({ turnId: "test-turn" }),
          level: "error",
          message: "final reply was not delivered to this chat",
        }),
      );
      expect(reply.state.anchorMessageId).toBeNull();
      if (failure !== "network") expect(reply.state.editSupported).toBe(false);

      const ctx = {
        session: { auth: { current: null } },
        state: reply.state,
      } as never;
      const next = await reply.channel.deliver?.(
        { context: ["Alice asks about her report."], message: "Please resend it." },
        ctx,
      );
      expect(next?.context).toEqual([
        expect.stringContaining(
          `Your previous reply was not delivered to this chat (error id ${errorId})`,
        ),
        "Alice asks about her report.",
      ]);
      const after = await reply.channel.deliver?.({ message: "Thank you." }, ctx);
      expect(after?.context).toBeUndefined();
    },
  );

  it("does not report unsupported narration edits as undelivered replies", async () => {
    const reply = streamingReply();
    await reply.delta("Hel", true);
    reply.adapter.editError = new NotImplementedError("editMessage");
    await reply.complete("narration");

    expect(reply.adapter.posted).toEqual([{ message: { markdown: "Hel" }, threadId: THREAD_ID }]);
    expect(reply.state.undeliveredReplyErrorId).toBeUndefined();
    expect(reply.state.editSupported).toBe(false);
  });

  function nativeStreamingReply(
    streamImpl: (
      threadId: string,
      textStream: AsyncIterable<string | StreamChunk>,
      options?: StreamOptions,
    ) => Promise<RawMessage | null>,
    options?: { readonly streamingEditIntervalMs?: number },
  ) {
    const adapter = testAdapter();
    adapter.stream = streamImpl;
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      logger: "warn",
      state: memoryState(),
      streamingEditIntervalMs: options?.streamingEditIntervalMs ?? 750,
      userName: "bot",
    });
    const compiled = compiledChannel<ChatSdkChannelState>(bridge.channel);
    const currentMessage = new Message({
      attachments: [],
      author: author(),
      formatted: parseMarkdown("hi"),
      id: "message-1",
      isMention: true,
      metadata: { dateSent: new Date("2026-01-01T00:00:00.000Z"), edited: false },
      raw: { team_id: "T01", text: "hi" },
      text: "hi",
      threadId: THREAD_ID,
    }).toJSON();
    const state: ChatSdkChannelState = {
      thread: {
        _type: "chat:Thread",
        adapterName: "test",
        channelId: CHANNEL_ID,
        currentMessage,
        id: THREAD_ID,
        isDM: false,
      },
    };
    const channel = { ...compiled.adapter, state };
    const ctx = buildAdapterContext(channel, stubSessionAccessor());
    return {
      adapter,
      channel,
      state,
      async delta(delta: string, first = false) {
        await callChannelEvent(
          channel,
          channelEvent("content.delta", {
            delta,
            partId: "part-1",
            ...(first && { kind: "text" }),
          }),
          ctx,
        );
      },
      async complete(value: string, phase: "narration" | "reply" = "reply") {
        await callChannelEvent(
          channel,
          channelEvent("content.completed", {
            kind: "text",
            partId: "part-1",
            phase,
            runId: "run-1",
            value,
          }),
          ctx,
        );
      },
      async settleModel(outcome: "abandoned" | "completed" | "failed" | "interrupted") {
        await callChannelEvent(
          channel,
          channelEvent("model.settled", { outcome, runId: "run-1" }),
          ctx,
        );
      },
    };
  }

  it("streams through adapter.stream with recipient and interval options when supported", async () => {
    const receivedChunks: string[] = [];
    let receivedOptions: StreamOptions | undefined;
    const reply = nativeStreamingReply(async (threadId, textStream, options) => {
      receivedOptions = options;
      for await (const chunk of textStream) {
        receivedChunks.push(typeof chunk === "string" ? chunk : chunk.type);
      }
      return { id: "streamed-1", raw: {}, threadId };
    });

    await reply.delta("not ", true);
    await reply.delta("a broken notification");
    await reply.complete("not a broken notification!");

    expect(receivedChunks).toEqual(["not ", "a broken notification", "!"]);
    expect(receivedOptions).toMatchObject({
      recipientTeamId: "T01",
      recipientUserId: "user-1",
      updateIntervalMs: 750,
    });
    expect(reply.adapter.posted).toEqual([]);
    expect(reply.adapter.edited).toEqual([]);
    expect(reply.state.streamPartId).toBeNull();
  });

  it("falls back without posting a placeholder when adapter.stream returns null", async () => {
    const reply = nativeStreamingReply(async () => null, { streamingEditIntervalMs: 60_000 });

    await reply.delta("Hello", true);
    await reply.delta(" world");
    await reply.complete("Hello world");

    expect(reply.adapter.posted).toEqual([{ message: { markdown: "Hello" }, threadId: THREAD_ID }]);
    expect(reply.adapter.edited).toEqual([
      { message: { markdown: "Hello world" }, messageId: "posted-1", threadId: THREAD_ID },
    ]);
  });

  it("reports an undelivered reply when adapter.stream fails", async () => {
    const logs = captureLogRecords();
    const reply = nativeStreamingReply(async () => {
      throw new Error("Slack chatStream failed");
    });

    await reply.delta("Hel", true);
    await reply.delta("lo");
    await reply.complete("Hello");

    const errorId = reply.state.undeliveredReplyErrorId;
    expect(errorId).toEqual(expect.any(String));
    expect(reply.adapter.posted).toEqual([
      {
        message: `I finished, but couldn't deliver my answer in this chat (error id \`${errorId}\`). Please ask me to resend it.`,
        threadId: THREAD_ID,
      },
    ]);
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        fields: expect.objectContaining({ turnId: "test-turn" }),
        level: "error",
        message: "final reply was not delivered to this chat",
      }),
    );
  });

  it("closes an active native stream when model.settled arrives without content.completed", async () => {
    const receivedChunks: string[] = [];
    let closed = false;
    const reply = nativeStreamingReply(async (threadId, textStream) => {
      for await (const chunk of textStream) {
        receivedChunks.push(typeof chunk === "string" ? chunk : chunk.type);
      }
      closed = true;
      return { id: "streamed-1", raw: {}, threadId };
    });

    await reply.delta("Partial", true);
    await reply.settleModel("interrupted");

    expect(closed).toBe(true);
    expect(receivedChunks).toEqual(["Partial"]);
    expect(reply.state.streamPartId).toBeNull();
  });
});

describe("chatSdkChannel call status", () => {
  it("shows top-level tool calls and ignores nested calls made inside a program", async () => {
    const adapter = testAdapter();
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      logger: "warn",
      state: memoryState(),
      userName: "bot",
    });
    const compiled = compiledChannel<ChatSdkChannelState>(bridge.channel);
    const channel = { ...compiled.adapter, state: { thread: THREAD } };
    const ctx = buildAdapterContext(channel, stubSessionAccessor());
    const fire = (type: "call.requested" | "call.progress" | "call.settled", data: unknown) =>
      callChannelEvent(channel, channelEvent(type, data), ctx);

    await fire("call.requested", {
      callId: "call_run",
      capability: { kind: "tool", label: "Run workflow", name: "workflow" },
      input: {},
      owner: { runId: "run-1" },
    });
    expect(adapter.typing).toEqual(["Run workflow..."]);

    await fire("call.requested", {
      callId: "call_run/1",
      capability: { kind: "tool", name: "read_file" },
      input: {},
      owner: { callId: "call_run" },
    });
    expect(adapter.typing).toEqual(["Run workflow..."]);
  });
});

describe("chatSdkChannel prompts the platform did not post", () => {
  it("posts the prompt again at the next commit when the post came back without an id", async () => {
    const adapter = testAdapter();
    const ids = ["", "posted-card"];
    adapter.postMessage = async (threadId, message) => {
      adapter.posted.push({ message, threadId });
      return { id: ids.shift() ?? "posted-extra", raw: message, threadId };
    };
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      logger: "warn",
      state: memoryState(),
      userName: "bot",
    });
    const compiled = compiledChannel<ChatSdkChannelState>(bridge.channel);
    const channel = { ...compiled.adapter, state: { thread: THREAD } };
    const view = emptySessionView();
    foldLine(
      view,
      {
        at: "2026-01-01T00:00:00.000Z",
        facts: [
          { data: {}, type: "session.started" },
          { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
          {
            data: {
              cause: { deliveryId: "d_0" },
              follows: null,
              turnId: "turn_0",
            },
            type: "turn.started",
          },
          {
            data: {
              interactionId: "q_1",
              request: { kind: "approval", prompt: "Deploy?" },
              subject: { turnId: "turn_0" },
            },
            type: "interaction.opened",
          } as SessionEvent,
        ],
      },
      0,
    );
    const ctx = {
      ...buildAdapterContext(channel, stubSessionAccessor()),
      view,
    };
    const commit = () =>
      callChannelEvent(
        channel,
        { at: "2026-01-01T00:00:00.000Z", facts: [] } as never,
        ctx as never,
      );

    await commit();
    expect(adapter.posted).toHaveLength(1);
    expect(channel.state).not.toHaveProperty("shownPromptId");

    await commit();
    expect(adapter.posted).toHaveLength(2);
    expect(channel.state).toMatchObject({
      pendingInputCards: {
        "posted-card": { requests: [{ interactionId: "q_1" }] },
      },
      shownPromptId: "q_1",
    });
  });
});

function testAdapter(): TestAdapter & Adapter {
  return new TestAdapter() as TestAdapter & Adapter;
}

class NotImplementedError extends Error {
  readonly code = "NOT_IMPLEMENTED";

  constructor(feature: string) {
    super(`${feature} is not implemented`);
    this.name = "NotImplementedError";
  }
}

class TestAdapter {
  readonly name = "test";
  readonly userName = "bot";
  chat: ChatInstance | null = null;
  posted: Array<{ message: AdapterPostableMessage; threadId: string }> = [];
  edited: Array<{ message: AdapterPostableMessage; messageId: string; threadId: string }> = [];
  typing: string[] = [];
  editError: Error | null = null;
  postEphemeral?: (
    threadId: string,
    userId: string,
    message: AdapterPostableMessage,
  ) => Promise<EphemeralMessage | null>;
  stream?: (
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
    options?: StreamOptions,
  ) => Promise<RawMessage | null>;

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
  }

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const body = (await request.json()) as { actionId?: string; value?: string };
    await this.chat?.processAction(
      {
        actionId: body.actionId ?? "",
        adapter: this as Adapter,
        messageId: "message-1",
        raw: body,
        threadId: THREAD_ID,
        user: author(),
        value: body.value,
      },
      options,
    );
    return new Response("ok");
  }

  channelIdFromThreadId(_threadId: string): string {
    return CHANNEL_ID;
  }

  decodeThreadId(threadId: string): { threadId: string } {
    return { threadId };
  }

  encodeThreadId(input: { threadId: string }): string {
    return input.threadId;
  }

  getChannelVisibility(): "workspace" {
    return "workspace";
  }

  isDM(): boolean {
    return false;
  }

  parseMessage(raw: { text?: string }): Message {
    const text = raw.text ?? "";
    return new Message({
      attachments: [],
      author: author(),
      formatted: parseMarkdown(text),
      id: "message-1",
      isMention: true,
      metadata: { dateSent: new Date("2026-01-01T00:00:00.000Z"), edited: false },
      raw: { text },
      text,
      threadId: THREAD_ID,
    });
  }

  renderFormatted(_content: FormattedContent): string {
    return "";
  }

  async fetchMessages(): Promise<FetchResult> {
    return { messages: [] };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    return {
      channelId: CHANNEL_ID,
      channelVisibility: "workspace",
      id: threadId,
      isDM: false,
      metadata: {},
    };
  }

  async postMessage(threadId: string, posted: AdapterPostableMessage): Promise<RawMessage> {
    this.posted.push({ message: posted, threadId });
    return { id: `posted-${this.posted.length}`, raw: posted, threadId };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    posted: AdapterPostableMessage,
  ): Promise<RawMessage> {
    if (this.editError) throw this.editError;
    this.edited.push({ message: posted, messageId, threadId });
    return { id: "edited", raw: posted, threadId };
  }

  async addReaction(): Promise<void> {}
  async deleteMessage(): Promise<void> {}
  async removeReaction(): Promise<void> {}
  async startTyping(_threadId: string, status = ""): Promise<void> {
    this.typing.push(status);
  }
}

function author() {
  return {
    fullName: "Test User",
    isBot: false,
    isMe: false,
    userId: "user-1",
    userName: "alice",
  } as const;
}

function memoryState(): StateAdapter {
  const values = new Map<string, unknown>();
  const lists = new Map<string, unknown[]>();
  const subscriptions = new Set<string>();
  return {
    async acquireLock(threadId: string) {
      return { expiresAt: Date.now() + 1_000, threadId, token: "lock" };
    },
    async appendToList(key: string, value: unknown) {
      lists.set(key, [...(lists.get(key) ?? []), value]);
    },
    async connect() {},
    async delete(key: string) {
      values.delete(key);
    },
    async dequeue() {
      return null;
    },
    async disconnect() {},
    async enqueue() {
      return 1;
    },
    async extendLock() {
      return true;
    },
    async forceReleaseLock() {},
    async get(key: string) {
      return (values.get(key) ?? null) as any;
    },
    async getList(key: string) {
      return (lists.get(key) ?? []) as any[];
    },
    async isSubscribed(threadId: string) {
      return subscriptions.has(threadId);
    },
    async queueDepth() {
      return 0;
    },
    async releaseLock() {},
    async set(key: string, value: unknown) {
      values.set(key, value);
    },
    async setIfNotExists(key: string, value: unknown) {
      if (values.has(key)) return false;
      values.set(key, value);
      return true;
    },
    async subscribe(threadId: string) {
      subscriptions.add(threadId);
    },
    async unsubscribe(threadId: string) {
      subscriptions.delete(threadId);
    },
  };
}

describe("chatSdkChannel uploadPolicy and fetchFile", () => {
  it("forwards uploadPolicy and delegates non-Chat-SDK URLs to config.fetchFile", async () => {
    const adapter = testAdapter();
    adapter.rehydrateAttachment = (serialized) => ({
      ...serialized,
      fetchData: async () => Buffer.from("01234567890"),
    });
    const customFetchFile = vi.fn(async (url: string) => ({
      bytes: Buffer.from(`fetched:${url}`),
      mediaType: "text/plain",
    }));
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      concurrency: "concurrent",
      fetchFile: customFetchFile,
      logger: "warn",
      state: memoryState(),
      uploadPolicy: { allowedMediaTypes: ["text/plain"], maxBytes: 10 },
      userName: "bot",
    });

    const compiled = compiledChannel(bridge.channel);
    expect(compiled.adapter.uploadPolicy).toEqual({
      allowedMediaTypes: ["text/plain"],
      maxBytes: 10,
    });

    const custom = await compiled.adapter.fetchFile!("https://cdn.example.com/a.txt");
    expect(customFetchFile).toHaveBeenCalledWith("https://cdn.example.com/a.txt", undefined);
    expect(custom).toEqual({
      bytes: Buffer.from("fetched:https://cdn.example.com/a.txt"),
      mediaType: "text/plain",
    });

    const ref = encodeChatSdkFileRef({
      adapter: "test",
      attachment: { mimeType: "text/plain", name: "big.txt", size: 11, type: "file" },
    });
    await expect(compiled.adapter.fetchFile!(ref.toString())).rejects.toThrow("upload limit");
    expect(customFetchFile).toHaveBeenCalledTimes(1);
  });

  it("routes receive() with an explicit continuationToken override and rejects empty overrides", async () => {
    const adapter = testAdapter();
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      concurrency: "concurrent",
      logger: "warn",
      state: memoryState(),
      userName: "bot",
    });
    const compiled = compiledChannel(bridge.channel);
    const send = vi.fn().mockResolvedValue({ deliveryId: "d1", sessionId: "s1" });
    const from = vi.fn(() => ({ send }));

    await compiled.receive!(
      {
        auth: null,
        message: "hello",
        target: {
          adapterName: "test",
          continuationToken: "user-session-2",
          threadId: "test:channel:thread",
        },
      },
      { from: from as never, resolveSession: vi.fn() },
    );
    expect(from).toHaveBeenCalledWith("user-session-2");

    await expect(
      compiled.receive!(
        {
          auth: null,
          message: "hello",
          target: {
            adapterName: "test",
            continuationToken: "   ",
            threadId: "test:channel:thread",
          },
        },
        { from: from as never, resolveSession: vi.fn() },
      ),
    ).rejects.toThrow("continuationToken must be a non-empty string");
  });
});

describe("chatSdkChannel initialization retries", () => {
  function bridgeWith(adapter: TestAdapter & Adapter) {
    return chatSdkChannel({
      adapters: { test: adapter },
      concurrency: "concurrent",
      logger: "silent",
      state: memoryState(),
      userName: "bot",
    });
  }

  it("retries adapter initialization on the next webhook after a transient failure", async () => {
    const adapter = testAdapter();
    const initialize = adapter.initialize.bind(adapter);
    let calls = 0;
    adapter.initialize = async (chat) => {
      calls += 1;
      if (calls === 1) throw new Error("transient adapter failure");
      await initialize(chat);
    };
    const bridge = bridgeWith(adapter);

    await expect(firePress(bridge.channel)).rejects.toThrow("transient adapter failure");
    const response = await firePress(bridge.channel);

    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    await firePress(bridge.channel);
    expect(calls).toBe(2);
  });

  it("retries after the state adapter fails to connect", async () => {
    const adapter = testAdapter();
    const state = memoryState();
    const connect = state.connect.bind(state);
    let connects = 0;
    state.connect = async () => {
      connects += 1;
      if (connects === 1) throw new Error("transient state failure");
      await connect();
    };
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      concurrency: "concurrent",
      logger: "silent",
      state,
      userName: "bot",
    });

    await expect(firePress(bridge.channel)).rejects.toThrow("transient state failure");
    const response = await firePress(bridge.channel);

    expect(response.status).toBe(200);
    expect(connects).toBe(2);
  });

  it("shares one adapter initialization between concurrent webhooks", async () => {
    const adapter = testAdapter();
    const initialize = adapter.initialize.bind(adapter);
    let calls = 0;
    adapter.initialize = async (chat) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await initialize(chat);
    };
    const bridge = bridgeWith(adapter);

    const responses = await Promise.all([firePress(bridge.channel), firePress(bridge.channel)]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(calls).toBe(1);
  });
});
