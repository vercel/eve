import type { TelegramChannelCredentials } from "#channels/telegram/credentials.js";
export type { TelegramChannelCredentials } from "#channels/telegram/credentials.js";
import type { ChannelEventContext, ChannelEventOf } from "#definitions/authoring/channel.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { TelegramInstrumentationMetadata } from "#channels/telegram/index.js";
import { defaultDeliverResult, type ChannelAdapterContext } from "#channel/adapter.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import { WebhookBodyTooLargeError } from "#channel/webhook-verify.js";
import type { ChannelInboundResult } from "#channel/inbound-result.js";
import type { DeliverPayload, SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { ChannelContinuationOps } from "#definitions/authoring/channel.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { createLogger, logError } from "#context/logging.js";
import {
  answerTelegramCallbackQuery,
  callTelegramApi,
  editTelegramMessageReplyMarkup,
  editTelegramMessageText,
  sendTelegramChatAction,
  sendTelegramMessage,
  splitTelegramMessageText,
  type TelegramApiOptions,
  type TelegramApiResponse,
  type TelegramMessageBody,
  type TelegramMessageResult,
} from "#channels/telegram/api.js";
import { TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX } from "#channels/telegram/authorization.js";
import { dispatchTelegramAuthorizationCallback } from "#channels/telegram/authorization-callback.js";
import {
  buildTelegramTurnMessage,
  collectTelegramFileParts,
  createTelegramFetchFile,
} from "#channels/telegram/attachments.js";
import {
  defaultEvents,
  defaultOnMessage,
  defaultTelegramAuth,
  isTelegramBotMentioned,
} from "#channels/telegram/defaults.js";
import {
  TELEGRAM_HITL_CALLBACK_PREFIX,
  isTelegramSyntheticResponse,
  resolveTelegramAnswers,
  telegramCallbackAnswer,
  telegramReplyAnswers,
  telegramResolvedPromptText,
  type TelegramHitlState,
} from "#channels/telegram/hitl.js";
import {
  formatTelegramContextBlock,
  parseTelegramUpdate,
  type TelegramCallbackQuery,
  type TelegramChatType,
  type TelegramMessage,
  type TelegramMessageReference,
} from "#channels/telegram/inbound.js";
import {
  mergeUploadPolicy,
  type UploadPolicy,
  type UploadPolicyInput,
} from "#channel/upload-policy.js";
import {
  initialTelegramState,
  resolveTelegramContinuationToken,
  stateFromTelegramCallbackQuery,
  stateFromTelegramMessage,
  telegramContinuationTokenFromState,
  telegramPostedMessageToken,
  telegramUserName,
} from "#channels/telegram/state.js";
import { applyResolvedSessionKey } from "#channel/continuation-token.js";
import { verifyTelegramRequest } from "#channels/telegram/verify.js";
import { defineChannel, POST, type Channel } from "#definitions/authoring/channel.js";
import { telegramInstrumentation } from "#channels/telegram/audience.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

const log = createLogger("telegram.channel");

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
  /** Explicit conversation id for a proactive session, if supplied. */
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

/** Telegram channel credentials. `webhookVerifier` is a custom inbound webhook verifier for forwarded webhooks. */

/** Proactive target by chat and optional topic. `conversationId` selects a separate proactive session; `initialMessage` posts before sending to the chat or topic session. The two are mutually exclusive. */
export interface TelegramReceiveTarget {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly initialMessage?: string | TelegramMessageBody;
  readonly messageThreadId?: number;
}

/** Result of an inbound Telegram message hook. Return `null` to drop the update. */
export type TelegramInboundResult = ChannelInboundResult;

type TelegramEventHandler<T extends SessionEvent["type"]> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<TelegramEventContext>,
) => void | Promise<void>;

/**
 * Per-event handlers for `telegramChannel({ events })`. Each entry overrides the built-in default
 * (handlers merge over {@link defaultEvents}). Every handler receives the event and a `ctx` whose
 * `channel` is the Telegram context.
 */
export interface TelegramChannelEvents {
  readonly "turn.started"?: TelegramEventHandler<"turn.started">;
  readonly "call.requested"?: TelegramEventHandler<"call.requested">;
  readonly "call.progress"?: TelegramEventHandler<"call.progress">;
  readonly "call.settled"?: TelegramEventHandler<"call.settled">;
  readonly "content.completed"?: TelegramEventHandler<"content.completed">;
  readonly "content.delta"?: TelegramEventHandler<"content.delta">;
  readonly "interaction.opened"?: TelegramEventHandler<"interaction.opened">;
  readonly "interaction.settled"?: TelegramEventHandler<"interaction.settled">;
  readonly "turn.settled"?: TelegramEventHandler<"turn.settled">;
  readonly "session.ended"?: TelegramEventHandler<"session.ended">;
  readonly "delivery.settled"?: TelegramEventHandler<"delivery.settled">;
}

/** Context handed to {@link TelegramSessionKeyResolver}. */
export interface TelegramSessionKeyContext {
  /** Default channel-local continuation token eve would otherwise use. */
  readonly defaultKey: string;
  /** Parsed inbound Telegram message. */
  readonly message: TelegramMessage;
}

/**
 * Resolves a custom channel-local continuation key for an inbound Telegram
 * message. Return `null` or `undefined` to fall back to `context.defaultKey`.
 */
export type TelegramSessionKeyResolver = (
  context: TelegramSessionKeyContext,
) => string | null | undefined | Promise<string | null | undefined>;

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
  /**
   * Optional resolver that picks the channel-local session key for each
   * inbound message. Return `null` or `undefined` to use the default chat/thread
   * key.
   */
  readonly sessionKey?: TelegramSessionKeyResolver;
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
  /** Auth attribute keys that may differ between one person's messages without splitting queued or steering turns. Defaults to `["message_id"]`; `[]` compares every key. */
  readonly preserveAuthAttributes?: readonly string[];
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

/** Telegram channel factory for webhook updates and proactive messages. */
export function telegramChannel(config: TelegramChannelConfig = {}): TelegramChannel {
  const uploadPolicy = mergeUploadPolicy(config.uploadPolicy);
  const onMessage = config.onMessage ?? defaultOnMessage;
  const mergedEvents: TelegramChannelEvents = {
    ...defaultEvents,
    ...config.events,
  };

  const channel = defineChannel<
    TelegramChannelState,
    TelegramChannelContext,
    TelegramReceiveTarget,
    TelegramInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    preserveAuthAttributes: config.preserveAuthAttributes ?? ["message_id"],
    uploadPolicy: config.uploadPolicy,
    state: initialTelegramState(config.botUsername),
    ...telegramInstrumentation,
    fetchFile: createTelegramFetchFile({
      api: config.api,
      credentials: config.credentials,
      policy: uploadPolicy,
    }),

    context(state, { continuation }) {
      return {
        state,
        telegram: buildTelegramHandle({ config, continuation, state }),
      };
    },

    routes: [
      POST<TelegramChannelState>(
        config.route ?? "/eve/v1/telegram",
        async (req, { from, resolveSession, waitUntil }) => {
          let body: string | null;
          try {
            body = await verifyInbound(req, config.credentials);
          } catch (error) {
            if (!(error instanceof WebhookBodyTooLargeError)) throw error;
            return new Response("payload too large", { status: 413 });
          }
          if (body === null) return new Response("unauthorized", { status: 401 });

          let raw: JsonObject;
          try {
            raw = parseJsonObject(JSON.parse(body) as unknown);
          } catch (error) {
            log.warn("inbound Telegram body is not valid JSON", { error });
            return new Response("ok");
          }

          const update = parseTelegramUpdate(raw);
          if (update === null) return new Response("ok");

          if (update.kind === "message") {
            waitUntil(
              dispatchMessage({
                config,
                message: update.message,
                onMessage,
                uploadPolicy,
                from,
                resolveSession,
              }),
            );
            return new Response("ok");
          }

          waitUntil(
            dispatchCallbackQuery({
              config,
              query: update.callbackQuery,
              from,
              resolveSession,
            }),
          );
          return new Response("ok");
        },
      ),
    ],

    async receive({ message, target, ...send }, { from }) {
      const receiveTarget = target as Partial<TelegramReceiveTarget>;
      const chatId = readChatId(receiveTarget.chatId);
      if (chatId === undefined) {
        throw new Error("telegramChannel().receive requires target.chatId.");
      }
      const messageThreadId =
        typeof receiveTarget.messageThreadId === "number"
          ? receiveTarget.messageThreadId
          : undefined;
      const requestedConversationId = readChatId(receiveTarget.conversationId);
      const initialMessage = receiveTarget.initialMessage;
      if (initialMessage !== undefined && requestedConversationId !== undefined) {
        throw new Error(
          "telegramChannel().receive: `conversationId` and `initialMessage` are mutually exclusive.",
        );
      }

      const receiveState: TelegramChannelState = {
        ...initialTelegramState(config.botUsername),
        chatId,
        conversationId: requestedConversationId ?? null,
        messageThreadId: messageThreadId ?? null,
      };

      if (initialMessage !== undefined) {
        const handle = buildTelegramHandle({
          config,
          state: receiveState,
        });
        await handle.sendMessage(initialMessage);
      }

      return from(telegramContinuationTokenFromState(receiveState)).send(message, {
        ...send,
        state: receiveState,
      });
    },

    events: mergedEvents,
  });

  attachTelegramDeliver(channel);
  return channel;
}

function buildTelegramHandle(input: {
  readonly config: TelegramChannelConfig;
  readonly continuation?: ChannelContinuationOps["continuation"];
  readonly state: TelegramChannelState;
}): TelegramHandle {
  const api = input.config.api;
  const state = input.state;
  const credentials = input.config.credentials;

  async function sendOne(body: TelegramMessageBody): Promise<TelegramMessageResult> {
    const posted = await sendMessage(body);
    state.chatType ??= posted.chatType ?? null;
    const activeToken = input.continuation?.token;
    const hasCustomToken =
      activeToken !== undefined && activeToken !== telegramContinuationTokenFromState(state);
    if (state.chatId && posted.id && (state.conversationId || hasCustomToken)) {
      input.continuation?.alias(telegramPostedMessageToken(state.chatId, posted.id));
    }
    return posted;
  }

  async function sendMessage(body: TelegramMessageBody): Promise<TelegramMessageResult> {
    const chatId = state.chatId ?? "";
    if (!chatId) throw new Error("telegramChannel: missing chat id for outbound message.");
    return sendTelegramMessage({
      apiBaseUrl: api?.apiBaseUrl,
      body: {
        ...body,
        message_thread_id: body.message_thread_id ?? state.messageThreadId ?? undefined,
      },
      credentials,
      fetch: api?.fetch,
      fileBaseUrl: api?.fileBaseUrl,
      chatId,
    });
  }

  return {
    botUsername: state.botUsername ?? input.config.botUsername,
    chatId: state.chatId ?? "",
    chatType: state.chatType ?? undefined,
    conversationId: state.conversationId ?? undefined,
    messageThreadId: state.messageThreadId ?? undefined,
    answerCallbackQuery(query) {
      return answerTelegramCallbackQuery({
        apiBaseUrl: api?.apiBaseUrl,
        callbackQueryId: query.callbackQueryId,
        credentials,
        fetch: api?.fetch,
        showAlert: query.showAlert,
        text: query.text,
      });
    },
    editMessageReplyMarkup(args) {
      const chatId = state.chatId ?? "";
      if (!chatId) throw new Error("telegramChannel: missing chat id for reply-markup edit.");
      return editTelegramMessageReplyMarkup({
        apiBaseUrl: api?.apiBaseUrl,
        chatId,
        credentials,
        fetch: api?.fetch,
        messageId: args.messageId,
        replyMarkup: args.replyMarkup,
      });
    },
    editMessageText(args) {
      const chatId = state.chatId ?? "";
      if (!chatId) throw new Error("telegramChannel: missing chat id for text edit.");
      return editTelegramMessageText({
        apiBaseUrl: api?.apiBaseUrl,
        chatId,
        credentials,
        fetch: api?.fetch,
        messageId: args.messageId,
        replyMarkup: args.replyMarkup,
        text: args.text,
      });
    },
    post(message) {
      return postTelegramMessage(message, sendOne);
    },
    postEphemeral(userId, message, options) {
      const body = typeof message === "string" ? { text: message } : message;
      const ephemeralParams: {
        callback_query_id?: string;
        receiver_user_id: string | number;
      } = {
        receiver_user_id: userId,
      };
      if (options?.callbackQueryId !== undefined) {
        ephemeralParams.callback_query_id = options.callbackQueryId;
      }
      return postTelegramMessage(
        {
          ...body,
          ephemeral_message_parameters: ephemeralParams,
        },
        sendMessage,
      );
    },
    request(method, body) {
      return callTelegramApi({
        apiBaseUrl: api?.apiBaseUrl,
        body,
        botToken: credentials?.botToken,
        fetch: api?.fetch,
        method,
      });
    },
    sendMessage(message) {
      return postTelegramMessage(message, sendOne);
    },
    async startTyping(action = "typing") {
      const chatId = state.chatId ?? "";
      if (!chatId) return;
      try {
        await sendTelegramChatAction({
          action,
          apiBaseUrl: api?.apiBaseUrl,
          chatId,
          credentials,
          fetch: api?.fetch,
          messageThreadId: state.messageThreadId ?? undefined,
        });
      } catch (error) {
        logError(log, "Telegram typing indicator failed — swallowed", error, {
          chatId,
        });
      }
    },
  };
}

async function postTelegramMessage(
  message: string | TelegramMessageBody,
  sendOne: (body: TelegramMessageBody) => Promise<TelegramMessageResult>,
): Promise<TelegramMessageResult> {
  const body = typeof message === "string" ? { text: message } : message;
  const chunks = splitTelegramMessageText(body.text);
  let first: TelegramMessageResult | undefined;

  for (const [index, text] of chunks.entries()) {
    const chunk =
      index === 0
        ? { ...body, text }
        : body.ephemeral_message_parameters === undefined
          ? { text }
          : {
              ephemeral_message_parameters: body.ephemeral_message_parameters,
              text,
            };
    const posted = await sendOne(chunk);
    if (first === undefined) first = posted;
  }

  return first ?? { id: "", raw: null };
}

async function verifyInbound(
  req: Request,
  credentials: TelegramChannelCredentials | undefined,
): Promise<string | null> {
  try {
    return await verifyTelegramRequest(req, {
      secretToken: credentials?.webhookVerifier ? undefined : credentials?.webhookSecretToken,
      webhookVerifier: credentials?.webhookVerifier,
    });
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw error;
    log.warn("telegram inbound verification failed", { error });
    return null;
  }
}

async function dispatchMessage(input: {
  readonly config: TelegramChannelConfig;
  readonly message: TelegramMessage;
  readonly onMessage: NonNullable<TelegramChannelConfig["onMessage"]>;
  readonly from: ChannelFrom<TelegramChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly uploadPolicy: UploadPolicy;
}): Promise<void> {
  if (input.message.from?.isBot === true) return;

  const state = stateFromTelegramMessage(input.message, input.config.botUsername);
  const telegram: TelegramContext = {
    telegram: buildTelegramHandle({ config: input.config, state }),
  };

  let result: TelegramInboundResult;
  try {
    result = await input.onMessage(telegram, input.message);
  } catch (error) {
    log.error("message handler failed", { error });
    return;
  }
  if (result === null || result === undefined) return;

  const fileParts = collectTelegramFileParts(input.message.attachments, input.uploadPolicy);
  const turnMessage = buildTelegramTurnMessage(input.message, fileParts);
  const contextBlock = formatTelegramContextBlock({
    botUsername: input.config.botUsername,
    chatId: input.message.chat.id,
    chatTitle: input.message.chat.title,
    chatType: input.message.chat.type,
    isMentioned: isTelegramBotMentioned(input.message, input.config.botUsername),
    messageId: input.message.messageId,
    messageThreadId: input.message.messageThreadId,
    userId: input.message.from?.id,
    username: input.message.from?.username,
  });
  const channelContext = result.context ?? [];

  try {
    const baseDefaultKey = telegramContinuationTokenFromState(state);
    const customKey =
      input.config.sessionKey === undefined
        ? undefined
        : await input.config.sessionKey({ defaultKey: baseDefaultKey, message: input.message });
    const token =
      customKey !== null && customKey !== undefined && customKey.trim().length > 0
        ? applyResolvedSessionKey(customKey, baseDefaultKey)
        : await resolveTelegramContinuationToken(
            state,
            state.replyToBotMessageId,
            input.resolveSession,
          );
    await input.from(token).send(turnMessage, {
      auth: result.auth,
      context: [contextBlock, ...channelContext],
      history: result.history,
      state,
      title: result.title,
      ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
    });
  } catch (error) {
    log.error("message delivery failed", { error });
  }
}

async function dispatchCallbackQuery(input: {
  readonly config: TelegramChannelConfig;
  readonly query: TelegramCallbackQuery;
  readonly from: ChannelFrom<TelegramChannelState>;
  readonly resolveSession: ChannelResolveSession;
}): Promise<void> {
  const state = stateFromTelegramCallbackQuery(input.query, input.config.botUsername);
  const telegram: TelegramContext = {
    telegram: buildTelegramHandle({ config: input.config, state }),
  };

  if (input.query.data?.startsWith(TELEGRAM_AUTHORIZATION_CALLBACK_PREFIX) === true) {
    await dispatchTelegramAuthorizationCallback({
      continuationToken: await resolveTelegramContinuationToken(
        state,
        input.query.message?.messageId,
        input.resolveSession,
      ),
      query: input.query,
      resolveSession: input.resolveSession,
      telegram: telegram.telegram,
    });
    return;
  }

  if (input.query.data?.startsWith(TELEGRAM_HITL_CALLBACK_PREFIX) === true) {
    const message = input.query.message;
    const data = input.query.data;
    const answer =
      message && state.chatId
        ? await respondOrRetireInactivePrompt(
            async () =>
              input
                .from(
                  await resolveTelegramContinuationToken(
                    state,
                    message.messageId,
                    input.resolveSession,
                  ),
                )
                .respond([telegramCallbackAnswer(data, message.messageId)], {
                  auth: defaultTelegramAuth({
                    ...message,
                    from: input.query.from,
                  }),
                  state: {
                    triggeringUserName: telegramUserName(input.query.from),
                  },
                }),
            {
              retirePrompt: (label) => retireInactivePrompt(telegram, message, label),
            },
            log,
          )
        : undefined;
    try {
      await telegram.telegram.answerCallbackQuery({
        callbackQueryId: input.query.id,
        text: answer?.outcome === "inactive" ? INACTIVE_REQUEST_NOTICE : "Answer received.",
      });
    } catch (error) {
      log.warn("Telegram callback-query acknowledgement failed", { error });
    }
    if (answer?.outcome === "inactive") await answer.retirement;
    return;
  }

  if (input.config.onCallbackQuery !== undefined) {
    try {
      await input.config.onCallbackQuery(telegram, input.query);
    } catch (error) {
      log.error("custom callback-query handler failed", { error });
    }
    return;
  }

  try {
    await telegram.telegram.answerCallbackQuery({
      callbackQueryId: input.query.id,
      text: "Unsupported action.",
    });
  } catch (error) {
    log.warn("Telegram unsupported callback-query acknowledgement failed", {
      error,
    });
  }
}

async function retireInactivePrompt(
  telegram: TelegramContext,
  message: TelegramMessageReference,
  label: string,
): Promise<void> {
  const replyMarkup = { inline_keyboard: [] };
  if (message.text === undefined) {
    await telegram.telegram.editMessageReplyMarkup({
      messageId: message.messageId,
      replyMarkup,
    });
    return;
  }
  await telegram.telegram.editMessageText({
    messageId: message.messageId,
    replyMarkup,
    text: telegramResolvedPromptText(message.text, label),
  });
}

function attachTelegramDeliver(channel: TelegramChannel): void {
  if (!isCompiledChannel(channel)) return;
  const adapter = channel.adapter;
  adapter.deliver = (payload: DeliverPayload, ctx: ChannelAdapterContext<TelegramChannelState>) => {
    const state = payload.state as Partial<TelegramChannelState> | undefined;
    recordTelegramName(ctx.state, ctx.session.auth.current, state?.triggeringUserName);
    const responses = [
      ...(payload.answers ?? []),
      ...telegramReplyAnswers(state?.replyToBotMessageId, payload.message),
    ];
    if (responses.some(isTelegramSyntheticResponse)) {
      const resolved = resolveTelegramAnswers(ctx.state, responses);
      if (resolved.length > 0) {
        return { answers: resolved };
      }
      if (payload.message !== undefined) {
        return { message: payload.message, context: payload.context };
      }
      return undefined;
    }
    return defaultDeliverResult(payload);
  };
}

function recordTelegramName(
  state: TelegramChannelState,
  caller: SessionAuthContext | null,
  name: string | null | undefined,
): void {
  if (caller === null || typeof name !== "string" || name === "") return;
  if (state.namesByPrincipal?.[caller.principalId] === name) return;
  state.namesByPrincipal = {
    ...state.namesByPrincipal,
    [caller.principalId]: name,
  };
}

function readChatId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}
