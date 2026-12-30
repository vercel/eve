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
  resolveSession: (token: string) => Promise<unknown> = async () => undefined,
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
      resolveSession: resolveSession as never,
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

  it("uses sessionKey when configured and falls back to the default key on null", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const sessionKey = vi.fn(async ({ message }: { readonly message: { readonly text: string } }) =>
      message.text.startsWith("custom") ? "custom:session:2" : null,
    );
    const channel = telegramChannel({
      api: {
        fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} }))),
      },
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
      sessionKey,
    });

    await firePost(
      channel,
      {
        message: {
          chat: { id: 42, type: "private" },
          from: { id: "U1", is_bot: false },
          message_id: 101,
          text: "custom hello",
        },
      },
      send,
    );
    expect(send.mock.calls.at(-1)?.[0]).toBe("custom:session:2");

    await firePost(
      channel,
      {
        message: {
          chat: { id: 42, type: "private" },
          from: { id: "U1", is_bot: false },
          message_id: 102,
          text: "default hello",
        },
      },
      send,
    );
    expect(send.mock.calls.at(-1)?.[0]).toBe("42::");
  });

  it("keeps sessionKey defaultKey stable when replying to a bot message with a registered message alias", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const seenDefaultKeys: string[] = [];
    const channel = telegramChannel({
      api: {
        fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} }))),
      },
      botUsername: BOT.username,
      credentials: { botToken: "bot-token", webhookSecretToken: SECRET },
      sessionKey: ({ defaultKey }) => {
        seenDefaultKeys.push(defaultKey);
        return `app:${defaultKey}`;
      },
    });

    await firePost(
      channel,
      {
        message: {
          chat: { id: 42, type: "private" },
          from: ALICE,
          message_id: 201,
          reply_to_message: { from: BOT, message_id: 199, text: "bot reply" },
          text: "follow up via reply",
        },
      },
      send,
      async (token) => (token === "message:42:199" ? "session_existing" : undefined),
    );

    expect(seenDefaultKeys).toEqual(["42::"]);
    expect(send.mock.calls.at(-1)?.[0]).toBe("app:42::");
  });
});
