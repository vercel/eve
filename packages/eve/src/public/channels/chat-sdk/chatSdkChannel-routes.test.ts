import { describe, expect, it, vi } from "vitest";

import { buildAdapterContext } from "#channel/adapter-context.js";
import { INACTIVE_REQUEST_NOTICE } from "#channel/inactive-prompt.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import type {
  Adapter,
  AdapterPostableMessage,
  ChatInstance,
  EphemeralMessage,
  FetchResult,
  FormattedContent,
  RawMessage,
  StateAdapter,
  ThreadInfo,
  WebhookOptions,
} from "#compiled/chat/index.js";
import { Message, parseMarkdown } from "#compiled/chat/index.js";
import { captureLogRecords } from "#internal/testing/log-records.js";
import {
  callChannelEvent,
  channelEvent,
  compiledChannel,
  stubSessionAccessor,
} from "#internal/testing/mocks/mock-channel-calls.js";
import { mockChannelContext } from "#internal/testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#internal/testing/mocks/mock-route-args.js";
import { chatSdkChannel, type ChatSdkChannelState } from "#public/channels/chat-sdk/index.js";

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
});

describe("chatSdkChannel replying from a fresh instance", () => {
  function freshInstance(adapter: TestAdapter & Adapter) {
    const bridge = chatSdkChannel({
      adapters: { test: adapter },
      logger: "warn",
      state: memoryState(),
      streaming: false,
      userName: "bot",
    });
    const compiled = compiledChannel<ChatSdkChannelState>(bridge.channel);
    const channel = { ...compiled.adapter, state: { thread: THREAD } };
    const ctx = buildAdapterContext(channel, stubSessionAccessor());
    return {
      delta: () =>
        callChannelEvent(
          channel,
          channelEvent("content.delta", { delta: "Hel", kind: "text", partId: "part-1" }),
          ctx,
        ),
      reply: (value: string) =>
        callChannelEvent(
          channel,
          channelEvent("content.completed", {
            kind: "text",
            partId: "part-1",
            phase: "reply",
            runId: "run-1",
            value,
          }),
          ctx,
        ),
    };
  }

  it("initializes adapters before posting, as adapters that unlock keys need", async () => {
    const adapter = testAdapter();
    adapter.requireInitialize = true;

    await freshInstance(adapter).reply("Hello");

    expect(adapter.chat).not.toBeNull();
    expect(adapter.posted).toEqual([{ message: { markdown: "Hello" }, threadId: THREAD_ID }]);
  });

  it("still posts when initialization fails", async () => {
    const adapter = testAdapter();
    adapter.initializeError = new Error("identity lookup failed");

    await freshInstance(adapter).reply("Hello");

    expect(adapter.posted).toEqual([{ message: { markdown: "Hello" }, threadId: THREAD_ID }]);
  });

  it("retries initialization on the next event after it fails", async () => {
    const logs = captureLogRecords();
    const adapter = testAdapter();
    adapter.requireInitialize = true;
    adapter.initializeError = new Error("key unlock failed");
    const instance = freshInstance(adapter);

    await instance.reply("First");
    await instance.delta();
    adapter.initializeError = null;
    await instance.reply("Second");

    expect(adapter.initializeCalls).toBe(2);
    expect(adapter.posted).toContainEqual({
      message: { markdown: "Second" },
      threadId: THREAD_ID,
    });
    expect(
      logs.records.filter((record) => record.message.startsWith("Chat SDK initialization failed")),
    ).toHaveLength(1);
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
  initializeCalls = 0;
  initializeError: Error | null = null;
  requireInitialize = false;
  postEphemeral?: (
    threadId: string,
    userId: string,
    message: AdapterPostableMessage,
  ) => Promise<EphemeralMessage | null>;

  async initialize(chat: ChatInstance): Promise<void> {
    this.initializeCalls += 1;
    if (this.initializeError) throw this.initializeError;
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
    if (this.requireInitialize && !this.chat) throw new Error("adapter not initialized");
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
