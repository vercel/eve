import { describe, expect, it, type Mock, vi } from "vitest";

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { INACTIVE_REQUEST_NOTICE } from "#channel/inactive-prompt.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { mockChannelContext } from "#testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { telegramChannel } from "#channels/telegram/index.js";

const SECRET = "telegram-secret";
const ALICE = { id: 42, is_bot: false };
const BOT = { id: 99, is_bot: true, username: "testbot" };

async function firePost(
  channel: unknown,
  body: unknown,
  send: Mock<(...args: any[]) => Promise<unknown>>,
): Promise<void> {
  if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
  const post = channel.routes.find((route) => route.method === "POST");
  if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
  const waitUntil = vi.fn();
  await post.handler(
    new Request("https://example.com/eve/v1/telegram", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
      method: "POST",
    }),
    {
      ...mockAgentRouteArgs(),
      attachSession: vi.fn() as never,
      ...mockChannelContext(send),
      resolveSession: async () => undefined,
      to: vi.fn() as never,
      params: {},
      requestIp: null,
      waitUntil,
    },
  );
  let drained = 0;
  while (drained < waitUntil.mock.calls.length) {
    const pending = waitUntil.mock.calls.slice(drained).map(([task]) => task as Promise<unknown>);
    drained = waitUntil.mock.calls.length;
    await Promise.allSettled(pending);
  }
}

describe("telegramChannel session routing", () => {
  const channel = telegramChannel({
    api: { fetch: async () => Response.json({ ok: true, result: true }) },
    botUsername: BOT.username,
    credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
  });

  function deliveries(chat: { id: number; type: string; is_forum?: boolean }) {
    const send = vi.fn().mockResolvedValue(undefined);
    return {
      send,
      tokens: () => send.mock.calls.map(([token]) => token),
      message: (message_id: number, text: string, fields = {}) =>
        firePost(channel, { message: { chat, from: ALICE, message_id, text, ...fields } }, send),
      press: (message: object) =>
        firePost(
          channel,
          { callback_query: { data: "eve:0", from: ALICE, id: "cb1", message } },
          send,
        ),
    };
  }

  it.each([
    { name: "group", type: "group", thread: {} },
    { name: "plain supergroup", type: "supergroup", thread: { message_thread_id: 101 } },
    { name: "General", type: "supergroup", thread: { message_thread_id: 101 }, is_forum: true },
  ])(
    "routes mentions, replies and buttons chat-wide in $name",
    async ({ type, thread, is_forum }) => {
      const chat = { id: -100123, type, is_forum };
      const { message, press, send, tokens } = deliveries(chat);
      const botMessage = { chat, from: BOT, message_id: 102, ...thread };
      await message(101, "@testbot first");
      await message(103, "@testbot second", { from: { id: 43, is_bot: false } });
      await message(104, "A follow-up", { reply_to_message: botMessage, ...thread });
      await press(botMessage);
      await message(105, "Not addressed to the bot");

      expect(tokens()).toEqual(Array(4).fill("-100123::"));
      expect(send.mock.calls[2]?.[1]).toMatchObject({
        message: "A follow-up",
        state: { replyToBotMessageId: "102", messageThreadId: null },
      });
      expect(send.mock.calls[3]?.[1]).toMatchObject({ answers: expect.any(Array) });
    },
  );

  it("shares a session within each forum topic but isolates different topics", async () => {
    const chat = { id: -100123, type: "supergroup", is_forum: true };
    const { message, press, tokens } = deliveries(chat);
    const topic = { is_topic_message: true, message_thread_id: 71 };
    await message(101, "@testbot first", topic);
    await message(102, "@testbot second", topic);
    await message(103, "@testbot other topic", { ...topic, message_thread_id: 72 });
    await press({ chat, from: BOT, message_id: 104, ...topic });

    expect(tokens()).toEqual(["-100123:71:", "-100123:71:", "-100123:72:", "-100123:71:"]);
  });

  it("does not re-key a proactive topic session when it posts a seed message", async () => {
    const chat = { id: -100123, type: "supergroup", is_forum: true };
    const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      Response.json({ ok: true, result: { chat, message_id: 110 } }),
    );
    const channel = telegramChannel({ api: { fetch }, credentials: { botToken: "bot-token" } });
    const send = vi.fn().mockResolvedValue(undefined);
    const ctx = mockChannelContext(send);
    await channel.receive!(
      {
        target: { chatId: chat.id, messageThreadId: 71, initialMessage: "Seed" },
        auth: null,
        message: "Start",
      },
      ctx,
    );
    await channel.receive!(
      {
        target: { chatId: chat.id, messageThreadId: 71, conversationId: 500 },
        auth: null,
        message: "Start separately",
      },
      ctx,
    );

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      chat_id: "-100123",
      message_thread_id: 71,
      text: "Seed",
    });
    expect(send.mock.calls.map(([token]) => token)).toEqual(["-100123:71:", "-100123:71:500"]);
  });

  it("keeps private chats chat-wide and preserves their topic IDs", async () => {
    const { message, tokens } = deliveries({ id: 42, type: "private" });
    for (const [index, threadId] of [undefined, undefined, 71, 71, 72].entries()) {
      await message(index + 1, "Hello", { message_thread_id: threadId });
    }

    expect(tokens()).toEqual(["42::", "42::", "42:71:", "42:71:", "42:72:"]);
  });
});

describe("telegramChannel press no session takes", () => {
  it("tells the presser a prompt is inactive without waiting for its buttons to clear", async () => {
    let releaseEdit!: () => void;
    const editHeld = new Promise<void>((resolve) => {
      releaseEdit = resolve;
    });
    const methods: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      const method = String(url).split("/").pop()!;
      methods.push(method);
      if (method === "editMessageText") await editHeld;
      return new Response(JSON.stringify({ ok: true, result: true }));
    });
    const channel = telegramChannel({
      api: { fetch: fetchMock },
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
    });

    const posted = firePost(
      channel,
      {
        callback_query: {
          data: "eve:0",
          from: { id: "U1", is_bot: false },
          id: "cb-inactive",
          message: { chat: { id: 42, type: "private" }, message_id: 55, text: "Deploy?" },
        },
      },
      vi.fn().mockRejectedValue(new SessionNotActiveError()),
    );
    await vi.waitFor(() => expect(methods).toEqual(["editMessageText", "answerCallbackQuery"]));
    releaseEdit();
    await posted;

    const ack = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/answerCallbackQuery"));
    expect(JSON.parse(String((ack![1] as RequestInit).body))).toEqual({
      callback_query_id: "cb-inactive",
      text: INACTIVE_REQUEST_NOTICE,
    });
    expect(methods).toEqual(["editMessageText", "answerCallbackQuery"]);
  });

  it("exposes ctx.activeTurn(), ctx.resolveSession(), and ctx.isSubscribed() in onMessage without waking parked sessions", async () => {
    const getTurnState = vi.fn().mockResolvedValue({
      status: "running",
      turnId: "turn_tg",
      waitingOn: ["approval"],
      workingTasks: [],
    });
    const fakeSession = { getTurnState, id: "sess_tg" };
    const resolveSession = vi.fn().mockResolvedValue(fakeSession);
    const send = vi.fn().mockResolvedValue(undefined);
    let observedTurn: unknown;
    let observedSubscribed: boolean | undefined;
    let observedSessionId: string | undefined;

    const channel = telegramChannel({
      api: { fetch: async () => Response.json({ ok: true, result: true }) },
      botUsername: BOT.username,
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
      async onMessage(ctx) {
        observedTurn = await ctx.activeTurn();
        observedSubscribed = await ctx.isSubscribed();
        observedSessionId = (await ctx.resolveSession())?.id;
        return null;
      },
    });

    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/telegram", {
        body: JSON.stringify({
          message: {
            chat: { id: 42, type: "supergroup" },
            from: ALICE,
            message_id: 77,
            text: "status?",
          },
        }),
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": SECRET,
        },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        ...mockChannelContext(send),
        resolveSession,
        to: vi.fn() as never,
        params: {},
        requestIp: null,
        waitUntil,
      },
    );
    await Promise.allSettled(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));

    expect(observedTurn).toEqual({
      status: "running",
      turnId: "turn_tg",
      waitingOn: ["approval"],
      workingTasks: [],
    });
    expect(observedSubscribed).toBe(true);
    expect(observedSessionId).toBe("sess_tg");
    expect(getTurnState).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("skips posted-message alias lookup when onMessage ignores a reply-to-bot message", async () => {
    const resolveSession = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue(undefined);

    const channel = telegramChannel({
      api: { fetch: async () => Response.json({ ok: true, result: true }) },
      botUsername: BOT.username,
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
      onMessage() {
        return null;
      },
    });

    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/telegram", {
        body: JSON.stringify({
          message: {
            chat: { id: 42, type: "supergroup" },
            from: ALICE,
            message_id: 78,
            reply_to_message: { chat: { id: 42, type: "supergroup" }, from: BOT, message_id: 50 },
            text: "ignore me",
          },
        }),
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": SECRET,
        },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        ...mockChannelContext(send),
        resolveSession,
        to: vi.fn() as never,
        params: {},
        requestIp: null,
        waitUntil,
      },
    );
    await Promise.all(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));

    expect(resolveSession).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["delivery", "handler"] as const)(
    "logs resolveSession storage failures during %s instead of rejecting waitUntil",
    async (phase) => {
      const resolveSession = vi.fn().mockRejectedValue(new Error("storage unavailable"));
      const send = vi.fn().mockResolvedValue(undefined);

      const channel = telegramChannel({
        api: { fetch: async () => Response.json({ ok: true, result: true }) },
        botUsername: BOT.username,
        credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
        async onMessage(ctx) {
          if (phase === "handler") {
            await ctx.activeTurn();
          }
          return { auth: null };
        },
      });

      if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
      const post = channel.routes.find((route) => route.method === "POST");
      if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
      const waitUntil = vi.fn();
      await post.handler(
        new Request("https://example.com/eve/v1/telegram", {
          body: JSON.stringify({
            message: {
              chat: { id: 42, type: "supergroup" },
              from: ALICE,
              message_id: 79,
              reply_to_message: { chat: { id: 42, type: "supergroup" }, from: BOT, message_id: 51 },
              text: "reply to bot",
            },
          }),
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": SECRET,
          },
          method: "POST",
        }),
        {
          ...mockAgentRouteArgs(),
          attachSession: vi.fn() as never,
          ...mockChannelContext(send),
          resolveSession,
          to: vi.fn() as never,
          params: {},
          requestIp: null,
          waitUntil,
        },
      );
      await expect(
        Promise.all(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>)),
      ).resolves.toBeDefined();

      expect(resolveSession).toHaveBeenCalledWith("message:42:51");
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("memoizes the resolved reply-to-bot alias across ctx.activeTurn() and delivery", async () => {
    const fakeSession = {
      getTurnState: vi.fn().mockResolvedValue({ status: "idle" }),
      id: "sess_alias",
    };
    const resolveSession = vi
      .fn()
      .mockImplementation(async (address: string) =>
        address === "message:42:52" ? fakeSession : undefined,
      );
    const send = vi.fn().mockResolvedValue(undefined);
    const fromAddresses: string[] = [];
    const baseCtx = mockChannelContext(send);

    const channel = telegramChannel({
      api: { fetch: async () => Response.json({ ok: true, result: true }) },
      botUsername: BOT.username,
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
      async onMessage(ctx) {
        expect(await ctx.activeTurn()).toEqual({ status: "idle" });
        return { auth: null };
      },
    });

    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/telegram", {
        body: JSON.stringify({
          message: {
            chat: { id: 42, type: "supergroup" },
            from: ALICE,
            message_id: 80,
            reply_to_message: { chat: { id: 42, type: "supergroup" }, from: BOT, message_id: 52 },
            text: "continue thread",
          },
        }),
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": SECRET,
        },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        ...baseCtx,
        from: ((address: string) => {
          fromAddresses.push(address);
          return baseCtx.from(address);
        }) as typeof baseCtx.from,
        resolveSession,
        to: vi.fn() as never,
        params: {},
        requestIp: null,
        waitUntil,
      },
    );
    await Promise.all(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));

    expect(fromAddresses).toEqual(["message:42:52"]);
    expect(resolveSession).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refreshes the cached reply alias after onMessage ends that session so delivery falls back to the chat address", async () => {
    let ended = false;
    const resolveSession = vi.fn(async (address: string) =>
      !ended && address === "message:42:52"
        ? ({
            getTurnState: vi.fn().mockResolvedValue({ status: "idle" }),
            id: "sess-alias",
          } as never)
        : undefined,
    );
    const send = vi.fn().mockResolvedValue(undefined);
    const end = vi.fn(async () => {
      ended = true;
      return undefined as never;
    });
    const sentAddresses: string[] = [];
    const baseCtx = mockChannelContext(send);

    const channel = telegramChannel({
      api: { fetch: async () => Response.json({ ok: true, result: true }) },
      botUsername: BOT.username,
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
      async onMessage(ctx) {
        expect(await ctx.activeTurn()).toEqual({ status: "idle" });
        await ctx.end({ reason: "reset" });
        return { auth: null };
      },
    });

    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
    const post = channel.routes.find((route) => route.method === "POST");
    if (!post || !isHttpRouteDefinition(post)) throw new Error("Expected a POST route.");
    const waitUntil = vi.fn();
    await post.handler(
      new Request("https://example.com/eve/v1/telegram", {
        body: JSON.stringify({
          message: {
            chat: { id: 42, type: "supergroup" },
            from: ALICE,
            message_id: 81,
            reply_to_message: { chat: { id: 42, type: "supergroup" }, from: BOT, message_id: 52 },
            text: "start fresh",
          },
        }),
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": SECRET,
        },
        method: "POST",
      }),
      {
        ...mockAgentRouteArgs(),
        attachSession: vi.fn() as never,
        ...baseCtx,
        from: ((address: string) => {
          const ops = baseCtx.from(address);
          return {
            ...ops,
            end,
            send: async (...args: Parameters<typeof ops.send>) => {
              sentAddresses.push(address);
              return await ops.send(...args);
            },
          };
        }) as typeof baseCtx.from,
        resolveSession,
        to: vi.fn() as never,
        params: {},
        requestIp: null,
        waitUntil,
      },
    );
    await Promise.all(waitUntil.mock.calls.map(([task]) => task as Promise<unknown>));

    expect(end).toHaveBeenCalledTimes(1);
    expect(sentAddresses).toEqual(["42::"]);
  });
});
