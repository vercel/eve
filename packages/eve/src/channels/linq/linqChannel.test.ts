import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  chatSdkChannel,
  createLinqAdapter,
  createMemoryState,
  directMessage,
  fetchMessage,
  markRead,
  newMessage,
  reaction,
  send,
  vercelOidc,
} = vi.hoisted(() => ({
  chatSdkChannel: vi.fn(),
  createLinqAdapter: vi.fn(
    (_config: Parameters<typeof import("@linqapp/chat-sdk-adapter").createLinqAdapter>[0]) => ({
      name: "linq",
    }),
  ),
  createMemoryState: vi.fn(() => ({ kind: "memory-state" })),
  directMessage: vi.fn(),
  fetchMessage: vi.fn(),
  markRead: vi.fn(),
  newMessage: vi.fn(),
  reaction: vi.fn(),
  send: vi.fn(),
  vercelOidc: vi.fn(),
}));

vi.mock("#channels/chat-sdk/index.js", () => ({
  chatSdkChannel: chatSdkChannel.mockImplementation(() => {
    const mockSessionOps = {
      activeTurn: vi.fn().mockResolvedValue({ status: "running", turnId: "turn_linq" }),
      cancel: vi.fn(),
      clear: vi.fn(),
      compact: vi.fn(),
      end: vi.fn(),
      resolveSession: vi.fn().mockResolvedValue({ id: "sess_linq" }),
      respond: vi.fn(),
      send: vi.fn(),
    };
    return {
      bot: {
        getAdapter: () => ({ fetchMessage, markRead }),
        onDirectMessage: directMessage,
        onNewMessage: newMessage,
        onReaction: reaction,
      },
      channel: { routes: [] },
      send,
      sessionOperations: vi.fn(() => mockSessionOps),
    };
  }),
  messageContentOf: (message: Message) => message.text,
}));
vi.mock("@chat-adapter/state-memory", () => ({ createMemoryState }));
vi.mock("@linqapp/chat-sdk-adapter", () => ({
  createLinqAdapter,
}));
vi.mock("#channels/auth.js", () => ({ vercelOidc }));

import { getEmoji, Message } from "chat";
import { defaultLinqAuth, linqChannel } from "#channels/linq/linqChannel.js";

function forgedWebhook(): Request {
  return new Request("https://agent.example/eve/v1/linq", {
    body: JSON.stringify({ event_type: "message.received", data: { direction: "inbound" } }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

describe("linqChannel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dispatches direct messages to eve", async () => {
    linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
    });
    const handler = directMessage.mock.calls[0]?.[0];
    if (handler === undefined) throw new Error("Expected an inbound direct-message handler.");
    const thread = { id: "thread-id" };
    const message = new Message({
      attachments: [],
      formatted: { type: "root", children: [] },
      metadata: { dateSent: new Date(0), edited: false },
      author: { fullName: "User", isBot: false, isMe: false, userId: "user", userName: "user" },
      id: "message-id",
      raw: {},
      text: "Hello Linq",
      threadId: thread.id,
    });

    await handler(thread, message);

    expect(markRead).toHaveBeenCalledWith(thread.id, message.id);
    expect(send).toHaveBeenCalledWith("Hello Linq", {
      idempotencyKey: "message-id",
      auth: {
        attributes: { user_name: "user" },
        authenticator: "linq-message",
        issuer: "linq",
        principalId: "linq:user",
        principalType: "user",
        subject: "user",
      },
      context: [],
      thread,
      title: undefined,
    });
  });

  it("tells the model which message a reply quotes", async () => {
    linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
    });
    const handler = directMessage.mock.calls[0]?.[0];
    if (handler === undefined) throw new Error("Expected an inbound direct-message handler.");
    const thread = { id: "thread-id" };
    const message = (text: string, raw: unknown, isMe = false) =>
      new Message({
        attachments: [],
        formatted: { type: "root", children: [] },
        metadata: { dateSent: new Date(0), edited: false },
        author: { fullName: "User", isBot: isMe, isMe, userId: "user", userName: "user" },
        id: "message-id",
        raw,
        text,
        threadId: thread.id,
      });
    fetchMessage.mockResolvedValueOnce(message("Dinner at 7?", {}, true));

    await handler(thread, message("yes", { reply_to: { message_id: "target-id" } }));

    expect(fetchMessage).toHaveBeenCalledWith(thread.id, "target-id");
    expect(send).toHaveBeenCalledWith(
      "yes",
      expect.objectContaining({
        context: [
          [
            "<reply_context>",
            'The person\'s message "yes" is a reply to one of your earlier messages (message_id: target-id).',
            "<quoted_message>",
            "Dinner at 7?",
            "</quoted_message>",
            "</reply_context>",
          ].join("\n"),
        ],
      }),
    );
  });

  it("defaults to in-memory state and eve's Linq adapter", () => {
    linqChannel({ credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" } });

    const config = chatSdkChannel.mock.calls[0]?.[0];
    expect(config.state).toEqual({ kind: "memory-state" });
    expect(config.adapters.linq).toBe(createLinqAdapter.mock.results[0]?.value);
    expect(config.adapters.linq.rehydrateAttachment).toEqual(expect.any(Function));
  });

  it("uses a supplied state adapter instead of in-memory state", () => {
    const state = { kind: "durable-state" } as never;

    linqChannel({ credentials: { apiKey: "linq-api-key" }, state });

    expect(createMemoryState).not.toHaveBeenCalled();
    expect(chatSdkChannel.mock.calls[0]?.[0].state).toBe(state);
  });

  it("uses the adapter returned by the adapter option, with attachment rehydration", () => {
    const wrapped = { name: "linq", wrapped: true };
    const adapter = vi.fn(() => wrapped as never);

    linqChannel({
      baseURL: "https://linq.example",
      credentials: { apiKey: "linq-api-key" },
      adapter,
    });

    const base = createLinqAdapter.mock.results[0]?.value;
    expect(createLinqAdapter.mock.calls[0]?.[0]).toMatchObject({ baseURL: "https://linq.example" });
    expect(adapter).toHaveBeenCalledWith(base);
    const config = chatSdkChannel.mock.calls[0]?.[0];
    expect(config.adapters.linq).toBe(wrapped);
    expect(wrapped).toHaveProperty("rehydrateAttachment", expect.any(Function));
  });

  it("uses lazy credentials and the managed credential verifier", async () => {
    const apiKey = vi.fn(async () => "rotating-token");
    const signingSecret = vi.fn(async () => "rotating-secret");
    const webhookVerifier = vi.fn(async () => true);

    linqChannel({ credentials: { apiKey, signingSecret, webhookVerifier } });

    const config = createLinqAdapter.mock.calls[0]?.[0];
    expect(config).not.toHaveProperty("signingSecret");
    const request = forgedWebhook();
    const rawBody = new Uint8Array();
    await expect(config?.webhookVerifier?.(request, rawBody)).resolves.toBe(true);
    expect(webhookVerifier).toHaveBeenCalledWith(request, rawBody);
    await expect(config?.credentials?.()).resolves.toEqual({
      apiKey: "rotating-token",
      signingSecret: "rotating-secret",
    });
  });

  it.each([
    ["default Vercel OIDC verifier", undefined],
    ["supplied verifier", () => null],
  ])("rejects webhooks when the %s returns a falsy result", async (_name, webhookVerifier) => {
    vercelOidc.mockReturnValue(async () => null);
    const { createLinqAdapter: createRealLinqAdapter } = await vi.importActual<
      typeof import("@linqapp/chat-sdk-adapter")
    >("@linqapp/chat-sdk-adapter");

    linqChannel({ credentials: { apiKey: "linq-api-key", webhookVerifier } });
    const config = createLinqAdapter.mock.calls[0]?.[0];
    if (config === undefined) throw new Error("Expected Linq adapter config.");
    const response = await createRealLinqAdapter(config).handleWebhook(forgedWebhook());

    expect(response.status).toBe(401);
  });

  it("rejects default-verified webhooks signed by another environment of the project", async () => {
    vercelOidc.mockReturnValue(async () => ({ principalType: "service", subject: "preview" }));
    const { createLinqAdapter: createRealLinqAdapter } = await vi.importActual<
      typeof import("@linqapp/chat-sdk-adapter")
    >("@linqapp/chat-sdk-adapter");

    linqChannel({ credentials: { apiKey: "linq-api-key" } });
    const config = createLinqAdapter.mock.calls[0]?.[0];
    if (config === undefined) throw new Error("Expected Linq adapter config.");
    const response = await createRealLinqAdapter(config).handleWebhook(forgedWebhook());

    expect(response.status).toBe(401);
  });

  it("drops blank inbound messages", async () => {
    linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
    });
    const handler = directMessage.mock.calls[0]?.[0];
    if (handler === undefined) throw new Error("Expected an inbound direct-message handler.");
    const thread = { id: "thread-id" };
    const message = new Message({
      attachments: [],
      formatted: { type: "root", children: [] },
      metadata: { dateSent: new Date(0), edited: false },
      author: { fullName: "User", isBot: false, isMe: false, userId: "user", userName: "user" },
      id: "message-id",
      raw: {},
      text: "  \n",
      threadId: thread.id,
    });

    await handler(thread, message);

    expect(markRead).toHaveBeenCalledWith(thread.id, message.id);
    expect(send).not.toHaveBeenCalled();
  });

  it("ignores tapbacks unless onTapback accepts them", () => {
    linqChannel({ credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" } });
    expect(reaction).not.toHaveBeenCalled();

    linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
      onTapback: (_ctx, tapback) => ({ auth: defaultLinqAuth(tapback) }),
    });
    expect(reaction).toHaveBeenCalledTimes(1);
  });

  it("keys tapbacks by the provider's event id so a retried webhook runs one turn", async () => {
    linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
      onTapback: () => ({ auth: null }),
    });
    const handler = reaction.mock.calls[0]?.[0];
    if (handler === undefined) throw new Error("Expected a tapback handler.");
    const user = { fullName: "User", isBot: false, isMe: false, userId: "user", userName: "user" };

    await handler({
      adapter: {},
      added: true,
      emoji: getEmoji("heart"),
      messageId: "message-id",
      raw: { event_id: "event-id" },
      rawEmoji: "love",
      thread: { toJSON: () => ({ id: "thread-id" }) },
      threadId: "thread-id",
      user,
    });

    expect(send).toHaveBeenCalledWith(
      "Tapback: Loved a message",
      expect.objectContaining({ idempotencyKey: "event-id" }),
    );
  });

  it("offers a tapback tool that takes standard tapbacks and emoji", () => {
    const channel = linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
    });

    expect(channel.tapbackTool().inputSchema).toMatchObject({
      properties: {
        tapback: {
          description: "One of love, like, dislike, laugh, emphasize, question, or a single emoji.",
        },
      },
    });
  });

  it("preserves signingSecret when apiKey is omitted instead of dropping credentials", async () => {
    linqChannel({
      credentials: { signingSecret: async () => "standalone-signing-secret" },
    });

    const adapterConfig = createLinqAdapter.mock.calls[0]?.[0];
    expect(adapterConfig?.webhookVerifier).toBeUndefined();
    expect(adapterConfig?.credentials).toBeTypeOf("function");
    await expect(adapterConfig?.credentials?.()).resolves.toEqual({
      apiKey: "",
      signingSecret: "standalone-signing-secret",
    });
  });

  it("exposes ctx.activeTurn(), ctx.resolveSession(), and ctx.isSubscribed() in onMessage", async () => {
    let observedTurn: unknown;
    let observedSessionId: string | undefined;
    let observedSubscribed: boolean | undefined;

    linqChannel({
      credentials: { apiKey: "linq-api-key", signingSecret: "linq-signing-secret" },
      async onMessage(ctx) {
        observedTurn = await ctx.activeTurn();
        observedSessionId = (await ctx.resolveSession())?.id;
        observedSubscribed = await ctx.isSubscribed();
        return null;
      },
    });
    const handler = directMessage.mock.calls[0]?.[0];
    if (handler === undefined) throw new Error("Expected an inbound direct-message handler.");
    const thread = { id: "thread-id" };
    const message = new Message({
      attachments: [],
      formatted: { type: "root", children: [] },
      metadata: { dateSent: new Date(0), edited: false },
      author: { fullName: "User", isBot: false, isMe: false, userId: "user", userName: "user" },
      id: "message-id",
      raw: {},
      text: "Check turn",
      threadId: thread.id,
    });

    await handler(thread, message);

    expect(observedTurn).toEqual({ status: "running", turnId: "turn_linq" });
    expect(observedSessionId).toBe("sess_linq");
    expect(observedSubscribed).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});
