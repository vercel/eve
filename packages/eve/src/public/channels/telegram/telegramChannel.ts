import { defaultDeliverResult, type ChannelAdapterContext } from "#channel/adapter.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import type { Interaction, RequestSettlement } from "#channel/interaction-prompts.js";
import { findPendingAuthorization } from "#channel/pending-authorization.js";
import { responderName } from "#channel/resolved-prompt.js";
import { postedIn, type SignIn, type SignInSurface } from "#channel/sign-in.js";
import { surfaceEvents } from "#channel/surface.js";
import type { DeliverPayload, SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { createLogger, logError } from "#internal/logging.js";
import { asIdString } from "#public/channels/shared/json.js";
import {
  buildSessionAuth,
  recordPrincipalName,
  type StandardChannelEvents,
} from "#public/channels/shared/platform.js";
import { verifyOrUnauthorized } from "#public/channels/shared/webhook.js";
import {
  callTelegramApi,
  editTelegramMessageText,
  sendTelegramChatAction,
  sendTelegramMessage,
  splitTelegramMessageText,
  telegramContinuationToken,
  type TelegramApiOptions,
  type TelegramApiResponse,
  type TelegramChannelCredentials,
  type TelegramMessageBody,
  type TelegramMessageResult,
} from "#public/channels/telegram/api.js";
import { telegramInstrumentation } from "#public/channels/telegram/audience.js";
import {
  buildTelegramTurnMessage,
  collectTelegramFileParts,
  createTelegramFetchFile,
} from "#public/channels/telegram/attachments.js";
import {
  TELEGRAM_HITL_CALLBACK_PREFIX,
  isTelegramSyntheticResponse,
  registerTelegramFreeformPrompt,
  registerTelegramHitlPrompt,
  renderTelegramInteraction,
  resolveTelegramAnswers,
  takeTelegramResolvedPrompt,
  telegramCallbackAnswer,
  telegramReplyAnswers,
  telegramResolvedPromptText,
  type TelegramHitlState,
} from "#public/channels/telegram/hitl.js";
import {
  formatTelegramContextBlock,
  parseTelegramUpdate,
  type TelegramCallbackQuery,
  type TelegramChatType,
  type TelegramMessage,
  type TelegramUser,
} from "#public/channels/telegram/inbound.js";
import type { TelegramInstrumentationMetadata } from "#public/channels/telegram/index.js";
import { verifyTelegramRequest } from "#public/channels/telegram/verify.js";
import { mergeUploadPolicy, type UploadPolicyInput } from "#public/channels/upload-policy.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#public/definitions/channel.js";
import type { ChannelContext } from "#shared/channel-context.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export type { TelegramChannelCredentials };

const log = createLogger("telegram.channel");
const TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX = "eve_auth:";

/** Minimal Telegram context (only `telegram`, no `state` or session ops), passed to `onMessage` and `onCallbackQuery` hooks before a session exists. Event handlers receive the richer {@link TelegramEventContext}. */
export interface TelegramContext {
  readonly telegram: TelegramHandle;
}

/** Channel-owned Telegram context returned by `context()`. */
export interface TelegramChannelContext extends TelegramContext {
  state: TelegramChannelState;
}

/** Event-handler Telegram context, including continuation routing. */
export interface TelegramEventContext extends TelegramChannelContext, ChannelContinuationOps {}

/** JSON-serializable Telegram channel state. */
export interface TelegramChannelState extends TelegramHitlState {
  /** Telegram bot username used for group mention detection, when configured. */
  botUsername?: string | null;
  /** Telegram chat id. */
  chatId: string | null;
  /** Telegram chat type, when known from an inbound update. */
  chatType: TelegramChatType | null;
  /** Group/supergroup conversation anchor message id. */
  conversationId: string | null;
  /** Forum topic id, when known. */
  messageThreadId: number | null;
  /** Telegram user id that triggered the current session/turn. */
  triggeringUserId?: string | null;
  /** @internal The name of the Telegram user who sent a delivery's message or press. */
  triggeringUserName?: string | null;
  /** @internal The name of the person behind each principal that sent or answered, so an answered prompt can name them. */
  namesByPrincipal?: Record<string, string>;
  /**
   * Bot message id that the triggering message replied to. The deliver hook
   * reads it from delivery state to answer a pending ForceReply prompt.
   */
  replyToBotMessageId?: string | null;
  /** @internal Public authorization status messages, keyed by connection name. */
  pendingAuthMessageIds?: Record<string, string>;
}

/** Target for `receive(telegram, { target })` proactive sessions. `chatId` is required. `conversationId` resumes an existing thread; `initialMessage` posts a seed message and starts a new thread from it. The two are mutually exclusive: supplying both throws. */
export interface TelegramReceiveTarget {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly initialMessage?: string | TelegramMessageBody;
  readonly messageThreadId?: number;
}

/** Result of an inbound Telegram message hook. Return `null` to drop the update. */
export type TelegramInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message. */
  readonly history?: readonly SessionHistoryMessage[];
  /** Overrides the workflow run title without changing the message sent to the model. */
  readonly title?: string;
  /** How this one message treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  readonly turnPolicy?: TurnPolicy;
} | null;

/**
 * Per-event handlers for `telegramChannel({ events })`. Each entry overrides the built-in default
 * (handlers merge over {@link defaultEvents}). Every handler receives the event and a `ctx` whose
 * `channel` is the Telegram context.
 */
export interface TelegramChannelEvents extends StandardChannelEvents<
  TelegramEventContext,
  | "turn.started"
  | "call.requested"
  | "call.progress"
  | "call.settled"
  | "content.completed"
  | "content.delta"
  | "interaction.opened"
  | "interaction.settled"
  | "turn.settled"
  | "session.ended"
  | "delivery.settled"
> {}

/** Configuration for {@link telegramChannel}. */
export interface TelegramChannelConfig {
  /** API transport overrides (base URLs, custom fetch). Credentials are supplied separately via `credentials`. */
  readonly api?: Omit<TelegramApiOptions, "credentials">;
  /** Bot username (without `@`) used to detect mentions and `/command@bot` in group chats. */
  readonly botUsername?: string;
  /** Bot token and inbound webhook verification settings. */
  readonly credentials?: TelegramChannelCredentials;
  /** Per-event handler overrides. See {@link TelegramChannelEvents}. */
  readonly events?: TelegramChannelEvents;
  /** Handler for non-HITL callback queries. */
  readonly onCallbackQuery?: (
    ctx: TelegramContext,
    query: TelegramCallbackQuery,
  ) => void | Promise<void>;
  /** Inbound message hook. Defaults to Telegram user auth and dispatch gating. */
  readonly onMessage?: (
    ctx: TelegramContext,
    message: TelegramMessage,
  ) => TelegramInboundResult | Promise<TelegramInboundResult>;
  /** Override the default webhook route path (`/eve/v1/telegram`). */
  readonly route?: string;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Inbound upload policy for Telegram photos and documents. */
  readonly uploadPolicy?: UploadPolicyInput;
}

/** Low-level Telegram handle on every channel context as `ctx.telegram`. `request` issues a raw Bot API call by method name and returns the decoded response. `post` and `sendMessage` are identical: each sends a message, splitting text over the 4096-character cap into multiple messages and resolving to the first. `startTyping` sends a chat action (defaults to `typing`) and never throws: it logs and swallows failures. */
export interface TelegramHandle {
  readonly botUsername: string | undefined;
  readonly chatId: string;
  readonly chatType: TelegramChatType | undefined;
  readonly conversationId: string | undefined;
  readonly messageThreadId: number | undefined;
  request(method: string, body?: JsonObject): Promise<TelegramApiResponse>;
  post(message: string | TelegramMessageBody): Promise<TelegramMessageResult>;
  /** Posts a group or supergroup message visible only to `userId`. */
  postEphemeral(
    userId: number | string,
    message: string | TelegramMessageBody,
    options?: { readonly callbackQueryId?: string },
  ): Promise<TelegramMessageResult>;
  sendMessage(message: string | TelegramMessageBody): Promise<TelegramMessageResult>;
  startTyping(action?: string): Promise<void>;
  answerCallbackQuery(input: {
    readonly callbackQueryId: string;
    readonly showAlert?: boolean;
    readonly text?: string;
  }): Promise<TelegramApiResponse>;
  editMessageReplyMarkup(input: {
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
  }): Promise<TelegramApiResponse>;
  editMessageText(input: {
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
    readonly text: string;
  }): Promise<TelegramApiResponse>;
}

/** Concrete return type of {@link telegramChannel}. */
export interface TelegramChannel extends Channel<
  TelegramChannelState,
  TelegramReceiveTarget,
  TelegramInstrumentationMetadata
> {}

/**
 * Default auth projection for Telegram webhook actors. A button press passes
 * the message it was on with the presser as `from`.
 */
export function defaultTelegramAuth(
  message: Pick<TelegramMessage, "chat" | "from" | "messageId" | "messageThreadId">,
): SessionAuthContext | null {
  const user = message.from;
  if (!user) return null;
  const groupScoped = message.chat.type === "group" || message.chat.type === "supergroup";
  return buildSessionAuth({
    attributes: {
      chat_id: message.chat.id,
      chat_title: message.chat.title,
      chat_type: message.chat.type,
      message_id: message.messageId,
      message_thread_id:
        message.messageThreadId !== undefined ? String(message.messageThreadId) : undefined,
      user_id: user.id,
      username: user.username,
    },
    authenticator: "telegram-webhook",
    issuer: groupScoped ? `telegram:${message.chat.id}` : "telegram",
    principalId: groupScoped ? `telegram:${message.chat.id}:${user.id}` : `telegram:${user.id}`,
    principalType: user.isBot ? "service" : "user",
  });
}

function renderAuthPrompt(
  signIn: Pick<SignIn, "displayName" | "instructions" | "url" | "userCode">,
) {
  return {
    reply_markup: signIn.url
      ? { inline_keyboard: [[{ text: `Sign in with ${signIn.displayName}`, url: signIn.url }]] }
      : undefined,
    text: [
      `Authorization required for ${signIn.displayName}.`,
      signIn.instructions,
      signIn.userCode === undefined ? undefined : `Code: ${signIn.userCode}`,
    ]
      .filter((p): p is string => Boolean(p))
      .join("\n\n"),
  };
}

function telegramSignIns(channel: TelegramEventContext): SignInSurface {
  const { telegram } = channel;
  const posting = async (message: string | TelegramMessageBody) => {
    try {
      return (await telegram.post(message)).id || undefined;
    } catch (error) {
      log.error("Telegram sign-in message delivery failed", { error });
      return undefined;
    }
  };
  return {
    private: telegram.chatType === "private",
    postChallenge: (signIn) => posting(renderAuthPrompt(signIn)),
    post: posting,
    postStatus: (signIn) => {
      const uid = channel.state.triggeringUserId;
      return posting({
        reply_markup: uid
          ? {
              inline_keyboard: [
                [
                  {
                    callback_data: `${TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX}${uid}`,
                    text: "Authorize",
                  },
                ],
              ],
            }
          : undefined,
        text: `Authorization required for ${signIn.displayName}. The requester must sign in to resume.`,
      });
    },
    async edit(messageId, text) {
      try {
        await telegram.editMessageText({ messageId, replyMarkup: { inline_keyboard: [] }, text });
      } catch (error) {
        log.error("Telegram sign-in status edit failed", { error });
      }
    },
    typing: () => telegram.startTyping(),
    posted: postedIn(channel.state, "pendingAuthMessageIds"),
  };
}

const defaultEvents: TelegramChannelEvents = surfaceEvents<TelegramEventContext>({
  typing: (channel) => channel.telegram.startTyping(),
  post: (channel, text) => channel.telegram.post(text),
  restart: "message",
  requests: {
    async show(channel: TelegramEventContext, request: Interaction) {
      const rendered = renderTelegramInteraction(request, channel.state);
      const posted = await channel.telegram.post({
        reply_markup: rendered.replyMarkup,
        text: rendered.text,
      });
      if (!posted.id) return;
      if (rendered.freeformRequestId !== undefined) {
        registerTelegramFreeformPrompt(channel.state, {
          messageId: posted.id,
          requestId: rendered.freeformRequestId,
        });
      } else {
        registerTelegramHitlPrompt(channel.state, request, {
          messageId: posted.id,
          text: rendered.text,
        });
      }
    },
    async settle(channel: TelegramEventContext, resolution: RequestSettlement) {
      const edit = takeTelegramResolvedPrompt(
        channel.state,
        resolution,
        responderName(channel.state.namesByPrincipal, resolution),
      );
      if (!edit) return;
      try {
        await channel.telegram.editMessageText({ ...edit, replyMarkup: { inline_keyboard: [] } });
      } catch (error) {
        log.warn("Telegram answered prompt edit failed", {
          error,
          requestId: resolution.interactionId,
        });
      }
    },
  },
  signIns: telegramSignIns,
});

function initialState(botUsername: string | undefined): TelegramChannelState {
  return {
    botUsername: botUsername ?? null,
    chatId: null,
    chatType: null,
    conversationId: null,
    hitlCallbacks: {},
    messageThreadId: null,
    nextHitlCallbackId: 0,
    pendingAuthMessageIds: {},
    pendingFreeformReplies: {},
    triggeringUserId: null,
  };
}

function tokenFromState(state: TelegramChannelState): string {
  return telegramContinuationToken({
    chatId: state.chatId ?? "",
    conversationId: state.chatType === "private" ? undefined : (state.conversationId ?? undefined),
    messageThreadId: state.messageThreadId ?? undefined,
  });
}

function userNameOf(user: TelegramUser): string | undefined {
  const parts = [user.firstName, user.lastName].filter((p): p is string => Boolean(p));
  return parts.length > 0 ? parts.join(" ") : user.username ? `@${user.username}` : undefined;
}

function isBotMentioned(
  message: Pick<TelegramMessage, "caption" | "text">,
  botUsername?: string,
): boolean {
  if (!botUsername) return false;
  const text = message.text || message.caption;
  const target = /^\/[A-Za-z0-9_]+@(?<t>[A-Za-z0-9_]+)(?:\s|$)/u.exec(text)?.groups?.t;
  if (target?.toLowerCase() === botUsername.toLowerCase()) return true;
  const escaped = botUsername.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^A-Za-z0-9_])@${escaped}(?=$|[^A-Za-z0-9_])`, "iu").test(text);
}

/** Telegram channel factory for webhook updates and proactive messages. */
export function telegramChannel(config: TelegramChannelConfig = {}): TelegramChannel {
  const uploadPolicy = mergeUploadPolicy(config.uploadPolicy);
  const onMessage =
    config.onMessage ??
    (async (ctx: TelegramContext, message: TelegramMessage): Promise<TelegramInboundResult> => {
      if (message.from?.isBot || message.chat.type === "channel") return null;
      const text = message.text || message.caption;
      if (text.trim().length === 0 && message.attachments.length === 0) return null;
      const bot = ctx.telegram.botUsername;
      const cmdMatch = /^\/[A-Za-z0-9_]+(?:@(?<target>[A-Za-z0-9_]+))?(?:\s|$)/u.exec(text);
      const isCmd =
        cmdMatch !== null &&
        (cmdMatch.groups?.target === undefined ||
          (bot !== undefined && cmdMatch.groups.target.toLowerCase() === bot.toLowerCase()));
      const isMention = bot !== undefined && text.toLowerCase().includes(`@${bot.toLowerCase()}`);
      if (
        message.chat.type !== "private" &&
        !message.replyToMessage?.from?.isBot &&
        !isCmd &&
        !isMention
      ) {
        return null;
      }
      await ctx.telegram.startTyping();
      return { auth: defaultTelegramAuth(message) };
    });

  const channel = defineChannel<
    TelegramChannelState,
    TelegramChannelContext,
    TelegramReceiveTarget,
    TelegramInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    uploadPolicy: config.uploadPolicy,
    state: initialState(config.botUsername),
    ...telegramInstrumentation,
    fetchFile: createTelegramFetchFile({
      api: config.api,
      credentials: config.credentials,
      policy: uploadPolicy,
    }),
    context: (state, session) => ({ state, telegram: buildHandle(config, state, session) }),
    routes: [
      POST<TelegramChannelState>(
        config.route ?? "/eve/v1/telegram",
        async (req, { from, resolveSession, waitUntil }) => {
          const body = await verifyOrUnauthorized(
            () =>
              verifyTelegramRequest(req, {
                secretToken: config.credentials?.webhookVerifier
                  ? undefined
                  : config.credentials?.webhookSecretToken,
                webhookVerifier: config.credentials?.webhookVerifier,
              }),
            (error) => log.warn("telegram inbound verification failed", { error }),
          );
          if (body instanceof Response) return body;

          let raw: JsonObject;
          try {
            raw = parseJsonObject(JSON.parse(body) as unknown);
          } catch (error) {
            log.warn("inbound Telegram body is not valid JSON", { error });
            return new Response("ok");
          }
          const update = parseTelegramUpdate(raw);
          if (!update) return new Response("ok");

          if (update.kind === "message") {
            waitUntil(dispatchMessage(config, update.message, onMessage, from, uploadPolicy));
          } else {
            waitUntil(dispatchCallbackQuery(config, update.callbackQuery, from, resolveSession));
          }
          return new Response("ok");
        },
      ),
    ],
    async receive({ message, target, ...send }, { from }) {
      const t = target as Partial<TelegramReceiveTarget>;
      const chatId = asIdString(t.chatId);
      if (!chatId) throw new Error("telegramChannel().receive requires target.chatId.");
      const requestedConversationId = asIdString(t.conversationId);
      if (t.initialMessage !== undefined && requestedConversationId !== undefined) {
        throw new Error(
          "telegramChannel().receive: `conversationId` and `initialMessage` are mutually exclusive.",
        );
      }
      const receiveState: TelegramChannelState = {
        ...initialState(config.botUsername),
        chatId,
        conversationId: requestedConversationId ?? null,
        messageThreadId: typeof t.messageThreadId === "number" ? t.messageThreadId : null,
      };
      if (t.initialMessage !== undefined) {
        await buildHandle(config, receiveState).sendMessage(t.initialMessage);
      }
      return from(tokenFromState(receiveState)).send(message, { ...send, state: receiveState });
    },
    events: { ...defaultEvents, ...config.events },
  });

  if (isCompiledChannel(channel)) {
    channel.adapter.deliver = (
      payload: DeliverPayload,
      ctx: ChannelAdapterContext<TelegramChannelState>,
    ) => {
      const delivered = payload.state as Partial<TelegramChannelState> | undefined;
      ctx.state.namesByPrincipal = recordPrincipalName(
        ctx.state.namesByPrincipal,
        ctx.session.auth.current?.principalId,
        typeof delivered?.triggeringUserName === "string"
          ? delivered.triggeringUserName
          : undefined,
      );
      const responses = [
        ...(payload.answers ?? []),
        ...telegramReplyAnswers(delivered?.replyToBotMessageId, payload.message),
      ];
      if (responses.some(isTelegramSyntheticResponse)) {
        const resolved = resolveTelegramAnswers(ctx.state, responses);
        if (resolved.length > 0) return { answers: resolved, context: payload.context };
        return payload.message !== undefined
          ? { message: payload.message, context: payload.context }
          : undefined;
      }
      return defaultDeliverResult(payload);
    };
  }

  return channel;
}

function buildHandle(
  config: TelegramChannelConfig,
  state: TelegramChannelState,
  session?: ChannelContext,
): TelegramHandle {
  const { api, credentials } = config;
  const requireChat = (op: string) => {
    if (!state.chatId) throw new Error(`telegramChannel: missing chat id for ${op}.`);
    return state.chatId;
  };
  const sendRaw = (body: TelegramMessageBody) =>
    sendTelegramMessage({
      apiBaseUrl: api?.apiBaseUrl,
      body: {
        ...body,
        message_thread_id: body.message_thread_id ?? state.messageThreadId ?? undefined,
      },
      chatId: requireChat("outbound message"),
      credentials,
      fetch: api?.fetch,
      fileBaseUrl: api?.fileBaseUrl,
    });
  const sendOne = async (body: TelegramMessageBody) => {
    const posted = await sendRaw(body);
    const chatType = state.chatType ?? posted.chatType ?? null;
    if (state.chatType === null && posted.chatType !== undefined) state.chatType = posted.chatType;
    if (posted.id && (chatType === "group" || chatType === "supergroup")) {
      state.conversationId = posted.id;
      if (state.chatId) {
        session?.continuation?.alias(
          telegramContinuationToken({
            chatId: state.chatId,
            conversationId: posted.id,
            messageThreadId: state.messageThreadId ?? undefined,
          }),
        );
      }
    }
    return posted;
  };
  const postChunked = async (
    message: string | TelegramMessageBody,
    sender: (b: TelegramMessageBody) => Promise<TelegramMessageResult>,
  ) => {
    const body = typeof message === "string" ? { text: message } : message;
    let first: TelegramMessageResult | undefined;
    for (const [i, text] of splitTelegramMessageText(body.text).entries()) {
      const posted = await sender(
        i === 0
          ? { ...body, text }
          : {
              ...(body.ephemeral_message_parameters && {
                ephemeral_message_parameters: body.ephemeral_message_parameters,
              }),
              text,
            },
      );
      first ??= posted;
    }
    return first ?? { id: "", raw: null };
  };

  return {
    botUsername: state.botUsername ?? config.botUsername,
    chatId: state.chatId ?? "",
    chatType: state.chatType ?? undefined,
    conversationId: state.conversationId ?? undefined,
    messageThreadId: state.messageThreadId ?? undefined,
    answerCallbackQuery: (q) =>
      callTelegramApi({
        apiBaseUrl: api?.apiBaseUrl,
        body: parseJsonObject({
          callback_query_id: q.callbackQueryId,
          show_alert: q.showAlert,
          text: q.text,
        }),
        botToken: credentials?.botToken,
        fetch: api?.fetch,
        method: "answerCallbackQuery",
      }),
    editMessageReplyMarkup: (args) =>
      callTelegramApi({
        apiBaseUrl: api?.apiBaseUrl,
        body: parseJsonObject({
          chat_id: requireChat("reply-markup edit"),
          message_id: Number(args.messageId),
          reply_markup: args.replyMarkup,
        }),
        botToken: credentials?.botToken,
        fetch: api?.fetch,
        method: "editMessageReplyMarkup",
      }),
    editMessageText: (args) =>
      editTelegramMessageText({
        apiBaseUrl: api?.apiBaseUrl,
        chatId: requireChat("text edit"),
        credentials,
        fetch: api?.fetch,
        messageId: args.messageId,
        replyMarkup: args.replyMarkup,
        text: args.text,
      }),
    post: (message) => postChunked(message, sendOne),
    postEphemeral: (userId, message, options) => {
      const body = typeof message === "string" ? { text: message } : message;
      return postChunked(
        {
          ...body,
          ephemeral_message_parameters: {
            ...(options?.callbackQueryId !== undefined && {
              callback_query_id: options.callbackQueryId,
            }),
            receiver_user_id: userId,
          },
        },
        sendRaw,
      );
    },
    request: (method, body) =>
      callTelegramApi({
        apiBaseUrl: api?.apiBaseUrl,
        body,
        botToken: credentials?.botToken,
        fetch: api?.fetch,
        method,
      }),
    sendMessage: (message) => postChunked(message, sendOne),
    async startTyping(action = "typing") {
      if (!state.chatId) return;
      try {
        await sendTelegramChatAction({
          action,
          apiBaseUrl: api?.apiBaseUrl,
          chatId: state.chatId,
          credentials,
          fetch: api?.fetch,
          messageThreadId: state.messageThreadId ?? undefined,
        });
      } catch (error) {
        logError(log, "Telegram typing indicator failed — swallowed", error, {
          chatId: state.chatId,
        });
      }
    },
  };
}

async function dispatchMessage(
  config: TelegramChannelConfig,
  message: TelegramMessage,
  onMessage: NonNullable<TelegramChannelConfig["onMessage"]>,
  from: ChannelFrom<TelegramChannelState>,
  uploadPolicy: ReturnType<typeof mergeUploadPolicy>,
): Promise<void> {
  if (message.from?.isBot) return;
  const state: TelegramChannelState = {
    ...initialState(config.botUsername),
    chatId: message.chat.id,
    chatType: message.chat.type,
    conversationId:
      message.chat.type === "private"
        ? null
        : message.replyToMessage?.from?.isBot
          ? message.replyToMessage.messageId
          : message.messageId,
    messageThreadId: message.messageThreadId ?? null,
    replyToBotMessageId: message.replyToMessage?.from?.isBot
      ? message.replyToMessage.messageId
      : null,
    triggeringUserId: message.from?.id ?? null,
    triggeringUserName: message.from ? (userNameOf(message.from) ?? null) : null,
  };
  let result: TelegramInboundResult;
  try {
    result = await onMessage({ telegram: buildHandle(config, state) }, message);
  } catch (error) {
    log.error("message handler failed", { error });
    return;
  }
  if (!result) return;
  const turnMessage = buildTelegramTurnMessage(
    message,
    collectTelegramFileParts(message.attachments, uploadPolicy),
  );
  const contextBlock = formatTelegramContextBlock({
    botUsername: config.botUsername,
    chatId: message.chat.id,
    chatTitle: message.chat.title,
    chatType: message.chat.type,
    isMentioned: isBotMentioned(message, config.botUsername),
    messageId: message.messageId,
    messageThreadId: message.messageThreadId,
    userId: message.from?.id,
    username: message.from?.username,
  });
  try {
    await from(tokenFromState(state)).send(turnMessage, {
      auth: result.auth,
      context: [contextBlock, ...(result.context ?? [])],
      history: result.history,
      state,
      title: result.title,
      ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
    });
  } catch (error) {
    log.error("message delivery failed", { error });
  }
}

async function dispatchCallbackQuery(
  config: TelegramChannelConfig,
  query: TelegramCallbackQuery,
  from: ChannelFrom<TelegramChannelState>,
  resolveSession: ChannelResolveSession,
): Promise<void> {
  const msg = query.message;
  const state: TelegramChannelState = {
    ...initialState(config.botUsername),
    ...(msg && {
      chatId: msg.chat.id,
      chatType: msg.chat.type,
      conversationId: msg.chat.type === "private" ? null : msg.messageId,
      messageThreadId: msg.messageThreadId ?? null,
    }),
    triggeringUserId: query.from.id,
  };
  const telegram = buildHandle(config, state);
  const token = tokenFromState(state);

  if (query.data?.startsWith(TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX)) {
    if (query.data.slice(TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX.length) !== query.from.id) {
      await telegram.answerCallbackQuery({
        callbackQueryId: query.id,
        showAlert: true,
        text: "Only the requester can authorize this connection.",
      });
      return;
    }
    if (!msg || !state.chatId) return;
    try {
      const session = await resolveSession(token);
      const authz = session
        ? await findPendingAuthorization(session, (s) => s.responseId === undefined)
        : undefined;
      if (!authz) {
        await telegram.answerCallbackQuery({
          callbackQueryId: query.id,
          showAlert: true,
          text: "This authorization request is no longer active.",
        });
        return;
      }
      await telegram.postEphemeral(query.from.id, renderAuthPrompt(authz), {
        callbackQueryId: query.id,
      });
      await telegram.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "Sign-in prompt sent privately.",
      });
    } catch (error) {
      log.error("Telegram authorization callback delivery failed", { error });
    }
    return;
  }

  if (query.data?.startsWith(TELEGRAM_HITL_CALLBACK_PREFIX)) {
    const data = query.data;
    const answer =
      msg && state.chatId
        ? await respondOrRetireInactivePrompt(
            () =>
              from(token).respond([telegramCallbackAnswer(data)], {
                auth: defaultTelegramAuth({ ...msg, from: query.from }),
                state: { triggeringUserName: userNameOf(query.from) },
              }),
            {
              retirePrompt: async (label) => {
                const replyMarkup = { inline_keyboard: [] };
                if (msg.text === undefined) {
                  await telegram.editMessageReplyMarkup({ messageId: msg.messageId, replyMarkup });
                } else {
                  await telegram.editMessageText({
                    messageId: msg.messageId,
                    replyMarkup,
                    text: telegramResolvedPromptText(msg.text, label),
                  });
                }
              },
            },
            log,
          )
        : undefined;
    try {
      await telegram.answerCallbackQuery({
        callbackQueryId: query.id,
        text: answer?.outcome === "inactive" ? INACTIVE_REQUEST_NOTICE : "Answer received.",
      });
    } catch (error) {
      log.warn("Telegram callback-query acknowledgement failed", { error });
    }
    if (answer?.outcome === "inactive") await answer.retirement;
    return;
  }

  if (config.onCallbackQuery) {
    try {
      await config.onCallbackQuery({ telegram }, query);
    } catch (error) {
      log.error("custom callback-query handler failed", { error });
    }
    return;
  }

  try {
    await telegram.answerCallbackQuery({ callbackQueryId: query.id, text: "Unsupported action." });
  } catch (error) {
    log.warn("Telegram unsupported callback-query acknowledgement failed", { error });
  }
}
