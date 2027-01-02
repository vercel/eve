import { startsReplyTurn } from "#channel/reply-turn.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { failureNotice } from "#channel/reply.js";
import { callLabel, showsActivity } from "#protocol/session-projection/ui-selectors.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import { type PromptQueueState, promptQueue } from "#channel/prompt-queue.js";
import type { MessageContent } from "#shared/message-content.js";

import type {
  ChannelFrom,
  ChannelRespondOptions,
  ChannelSendOptions,
} from "#channel/channel-operations.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
import type { ChannelContext } from "#shared/channel-context.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { assertWithinLimit, overLimit } from "#attachments/limited-read.js";
import { truncate as truncateText } from "#channel/text.js";
import { createLogger } from "#context/logging.js";
import type { RequestSettlement } from "#channel/interaction-prompts.js";
import type { FetchFileFunction, FetchFileResult } from "#shared/channel-definition.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { type Answer, parseAnswers, type StrictAnswers } from "#shared/input.js";
import type {
  ActionEvent,
  Adapter,
  ChatConfig,
  SerializedThread,
  Thread,
  WebhookOptions,
} from "chat";
import { Chat, Message, ThreadImpl } from "chat";
import { chatSdkSignIns } from "#channels/chat-sdk/authorization.js";
import { requestSettlementOf } from "#channel/interaction-prompts.js";
import { settleSignIn, showSignIn } from "#channel/sign-in.js";
import { parseChatSdkFileRef } from "#attachments/chat-sdk-file-ref.js";
import {
  decodeInputAction,
  renderInteractions,
  renderRetiredInputRequest,
  resolveCardActionAnswer,
  type SettledCardRequest,
} from "#channels/chat-sdk/input-actions.js";
import {
  reportUndeliveredReply,
  type UndeliveredReplyState,
  withUndeliveredReplyNote,
} from "#channel/undelivered-reply.js";
import { mergeUploadPolicy, type UploadPolicyInput } from "#channel/upload-policy.js";
import {
  applyStreamDelta,
  closeActiveTextStream,
  editChatSdkMessage,
  finalizeStream,
  ignoreNotImplemented,
  resetStream,
  type ChatSdkStreamState,
} from "#channels/chat-sdk/stream.js";
import {
  defineChannel,
  GET,
  POST,
  type Channel,
  type ChannelEvents,
  type ChannelContinuationOps,
  type RouteHandlerArgs,
  type Delivery,
} from "#definitions/authoring/channel.js";
import { chatSdkInstrumentation } from "#channels/chat-sdk/audience.js";

const log = createLogger("chat-sdk.channel");
const DEFAULT_ROUTE = "/eve/v1";
const DEFAULT_INPUT_ACTION_PREFIX = "eve_input:";
const DEFAULT_STREAMING_EDIT_INTERVAL_MS = 1_000;
const MAX_TYPING_STATUS = 80;
const SETTLED_INPUT_CARDS_MAX = 50;
const CARD_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const SURFACE_NAME = "this chat";

type ChatSdkAdapters = Record<string, Adapter>;
interface ActiveWebhookContext {
  readonly from: ChannelFrom<ChatSdkChannelState>;
}

const ActiveWebhookKey = new ContextKey<ActiveWebhookContext>("chat-sdk.active-webhook", {
  persistence: "virtual",
});

/** Durable Chat SDK thread state. */
export interface ChatSdkChannelState
  extends Record<string, unknown>, ChatSdkStreamState, PromptQueueState, UndeliveredReplyState {
  thread: SerializedThread | null;
  /** @internal The session started from a thread ID whose DM status is unknown, so it reports no space. */
  spaceUnknown?: boolean;
  /** @internal Buffered first line of a tool-call message, surfaced as typing status. */
  pendingToolCallMessage?: string | null;
  /** @internal Authorization status messages, keyed by connection name. */
  pendingAuthMessageIds?: Record<string, string>;
  /**
   * The Chat SDK user behind each principal that sent a message, so a sign-in
   * reaches them privately. `null` once more than one person sent as it.
   */
  usersByPrincipal?: Record<string, string | null>;
  /** @internal The name of the person behind each principal that sent or answered, so an answered card can name them. */
  namesByPrincipal?: Record<string, string>;
  /** @internal Posted input request cards, keyed by message id, until eve resolves every request on them. */
  pendingInputCards?: Record<string, ChatSdkPendingInputCard>;
  /** Id of the latest message someone other than the bot sent in the thread. */
  latestMessageId?: string;
}

/** One posted card's requests and the resolutions eve has reported for them so far. */
export interface ChatSdkPendingInputCard {
  readonly requests: readonly Interaction[];
  readonly resolved: Readonly<Record<string, RequestSettlement>>;
}

/**
 * Thread selector accepted by `chatSdkChannel().receive`. Pass a serialized
 * Chat SDK thread when possible; `threadId` plus `adapterName` is supported for
 * proactive sends that only have a provider-native thread id.
 */
export interface ChatSdkReceiveTarget {
  readonly adapterName?: string;
  /** Explicit channel-local continuation token overriding `thread.id`. */
  readonly continuationToken?: string;
  readonly thread?: SerializedThread;
  readonly threadId?: string;
}

/**
 * Channel-owned metadata exposed to eve instrumentation.
 */
export interface ChatSdkInstrumentationMetadata extends Record<string, unknown> {
  readonly adapterName: string | null;
  readonly channelId: string | null;
  readonly isDM: boolean | null;
  readonly threadId: string | null;
}

/**
 * Per-session context passed to `chatSdkChannel({ events })` handlers. `thread`
 * is rebuilt from persisted channel state using the configured Chat SDK
 * adapter, so default handlers can post back to the originating chat thread.
 */
export interface ChatSdkChannelContext<TAdapters extends ChatSdkAdapters = ChatSdkAdapters> {
  readonly bot: Chat<TAdapters>;
  readonly thread: Thread | null;
  state: ChatSdkChannelState;
  /** Whether streamed deltas are delivered as they arrive. */
  readonly streaming: boolean;
  /** Minimum interval between streaming edits, in ms. */
  readonly streamingEditIntervalMs: number;
}

/** Event-handler context for `chatSdkChannel`, including continuation routing. */
export interface ChatSdkEventContext<TAdapters extends ChatSdkAdapters = ChatSdkAdapters>
  extends ChatSdkChannelContext<TAdapters>, ChannelContinuationOps {}

/**
 * Per-event handlers for `chatSdkChannel({ events })`. Each supplied handler
 * replaces the built-in default for that event.
 */
export type ChatSdkChannelEvents<TAdapters extends ChatSdkAdapters = ChatSdkAdapters> =
  ChannelEvents<ChatSdkChannelContext<TAdapters>>;

/** Selects the Chat SDK thread that owns the eve continuation token. */
interface ChatSdkThreadOptions {
  readonly auth?: SessionAuthContext | null;
  /**
   * Explicit channel-local continuation token overriding the Chat SDK
   * thread's default id so hosts can route one chat across multiple sessions.
   */
  readonly continuationToken?: string;
  readonly thread: SerializedThread | Thread | string;
  /**
   * Required when `thread` is a string that does not include the Chat SDK
   * adapter prefix. Prefer passing the `Thread` object from the Chat SDK handler
   * when possible.
   */
  readonly adapterName?: string;
}

/**
 * Options for `bridge.send`: channel send options plus the thread. The thread
 * determines the eve continuation token and persisted channel state.
 */
export interface ChatSdkSendOptions extends ChatSdkThreadOptions, Omit<ChannelSendOptions, "auth"> {
  /**
   * Answers the input request on the card eve posted as `messageId` with
   * `optionId`, when that card is still waiting on it. Otherwise eve delivers
   * the message as usual.
   */
  readonly inputAnswer?: ChatSdkInputAnswer;
  /**
   * Controls how this input interacts with an active eve turn on the same
   * thread. Defaults to the channel's `turnPolicy`, then `"steer"`.
   */
  readonly turnPolicy?: TurnPolicy;
}

/** An option chosen for the input request card posted as `messageId`. */
export interface ChatSdkInputAnswer {
  readonly messageId: string;
  readonly optionId: string;
}

/** Options for `bridge.respond`: channel respond options plus the thread. */
export interface ChatSdkRespondOptions
  extends ChatSdkThreadOptions, Omit<ChannelRespondOptions, "auth" | "state"> {}

/**
 * Configuration for {@link chatSdkChannel}. It accepts normal Chat SDK
 * `ChatConfig` fields, plus eve route and event settings.
 */
export interface ChatSdkChannelConfig<
  TAdapters extends ChatSdkAdapters = ChatSdkAdapters,
> extends Omit<ChatConfig<TAdapters>, "adapters"> {
  /** Map of Chat SDK adapter name to adapter instance. */
  readonly adapters: TAdapters;
  /**
   * Base route for generated adapter webhooks. Defaults to `/eve/v1`, so an
   * adapter named `slack` mounts at `/eve/v1/slack`.
   */
  readonly route?: string;
  /**
   * Per-adapter route overrides. Use when a provider requires a fixed webhook
   * URL or when migrating an existing endpoint without changing provider
   * settings.
   */
  readonly routes?: Partial<Record<Extract<keyof TAdapters, string>, string>>;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Extra Chat SDK webhook options. eve owns `waitUntil`. */
  readonly webhook?: Omit<WebhookOptions, "waitUntil">;
  /** Optional eve event handlers. Supplied handlers replace built-in defaults. */
  readonly events?: ChatSdkChannelEvents<TAdapters>;
  /**
   * Prefix for default eve HITL button action ids. Change this if your Chat SDK
   * app already uses the `eve_input:` prefix.
   */
  readonly inputActionPrefix?: string;
  /**
   * Auth resolver for default HITL button clicks. Defaults to `null`; provide a
   * resolver when continued sessions should keep user or tenant auth.
   */
  readonly resolveInputAuth?: (
    event: ActionEvent,
  ) => SessionAuthContext | null | Promise<SessionAuthContext | null>;
  /**
   * Whether the default handlers stream assistant output as deltas arrive,
   * using native adapter streaming when available and post+edit otherwise.
   * Defaults to `true`. Set to `false` for adapters that only deliver one
   * message per turn (e.g. email), so replies post once on completion.
   */
  readonly streaming?: boolean;
  /**
   * Minimum interval between streaming edits, in ms. Defaults to `1000`. Only
   * used when `streaming` is enabled and the adapter supports editing.
   */
  readonly streamingEditIntervalMs?: number;
  /**
   * Custom file fetcher for non-Chat-SDK file URLs. Runs when a URL is not a
   * Chat SDK attachment reference.
   */
  readonly fetchFile?: FetchFileFunction;
  /** Auth attribute keys that may differ between one person's messages without splitting queued or steering turns. Unset by default; `[]` compares every key. */
  readonly preserveAuthAttributes?: readonly string[];
  /** Upload policy limiting inbound attachment size and allowed media types. */
  readonly uploadPolicy?: UploadPolicyInput;
}

/** Concrete channel value returned on `bridge.channel`. */
export interface ChatSdkChannel extends Channel<
  ChatSdkChannelState,
  ChatSdkReceiveTarget,
  ChatSdkInstrumentationMetadata
> {}

/**
 * Return value of {@link chatSdkChannel}. Export `channel` from
 * `agent/channels/<name>.ts`, then register handlers on `bot` and call `send`
 * from those handlers to hand work to eve.
 */
export interface ChatSdkChannelBridge<TAdapters extends ChatSdkAdapters = ChatSdkAdapters> {
  readonly bot: Chat<TAdapters>;
  readonly channel: ChatSdkChannel;
  /**
   * Starts or resumes an eve session from inside a Chat SDK webhook handler.
   * Use `channel.receive(...)` for proactive sends that are not handling an
   * inbound Chat SDK webhook.
   */
  send(message: MessageContent, options: ChatSdkSendOptions): Promise<Delivery>;
  /**
   * Answers pending input requests on the thread's session from inside a Chat
   * SDK webhook handler. Never creates a session.
   */
  respond<const TResponses extends readonly Answer[]>(
    answers: StrictAnswers<TResponses>,
    options: ChatSdkRespondOptions,
  ): Promise<Delivery>;
}

/**
 * Creates an eve channel backed by one Chat SDK runtime and its adapters.
 *
 * @example
 * ```ts
 * import { createSlackAdapter } from "@chat-adapter/slack";
 * import { createMemoryState } from "@chat-adapter/state-memory";
 * import { chatSdkChannel } from "eve/channels/chat-sdk";
 *
 * export const { bot, channel, send } = chatSdkChannel({
 *   userName: "acme",
 *   adapters: { slack: createSlackAdapter() },
 *   state: createMemoryState(),
 * });
 *
 * bot.onNewMention(async (thread, message) => {
 *   await send(message.text, { thread });
 * });
 * ```
 */
export function chatSdkChannel<TAdapters extends ChatSdkAdapters>(
  config: ChatSdkChannelConfig<TAdapters>,
): ChatSdkChannelBridge<TAdapters> {
  const bot = new Chat<TAdapters>(config as ChatConfig<TAdapters>);
  const inputActionPrefix = config.inputActionPrefix ?? DEFAULT_INPUT_ACTION_PREFIX;
  const streaming = config.streaming ?? true;
  const streamingEditIntervalMs =
    config.streamingEditIntervalMs ??
    config.streamingUpdateIntervalMs ??
    DEFAULT_STREAMING_EDIT_INTERVAL_MS;
  const fallbackStreamingPlaceholderText = config.fallbackStreamingPlaceholderText ?? null;
  const mergedEvents: ChatSdkChannelEvents<TAdapters> = {
    ...defaultEvents<TAdapters>(inputActionPrefix),
    ...config.events,
  };

  bot.onAction(async (event: ActionEvent) => {
    const response = decodeInputAction(
      event.actionId,
      inputActionPrefix,
      event.value,
      event.messageId,
    );
    if (!response) return;
    const { thread } = event;
    if (!thread) {
      throw new Error(
        "chatSdkChannel input actions require a thread on the Chat SDK action event.",
      );
    }
    const auth = config.resolveInputAuth ? await config.resolveInputAuth(event) : null;
    const storedCardToken =
      event.messageId !== undefined && event.messageId.length > 0
        ? await bot.getState().get<string>(chatSdkCardStateKey(thread.id, event.messageId))
        : null;
    const cardToken =
      typeof storedCardToken === "string" && storedCardToken.length > 0
        ? storedCardToken
        : undefined;
    const answer = await respondOrRetireInactivePrompt(
      () =>
        bridgeRespond(
          bot,
          [response],
          {
            auth,
            ...(cardToken !== undefined && { continuationToken: cardToken }),
            thread: thread.toJSON(),
          },
          { responderName: chatSdkUserName(event.user) },
        ),
      {
        retirePrompt: (label) => retireInputCard(thread, event.messageId, label),
      },
      log,
    );
    if (answer.outcome === "failed") throw answer.error;
    if (answer.outcome === "delivered") return;
    await Promise.all([
      answer.retirement,
      thread
        .postEphemeral(event.user, { markdown: INACTIVE_REQUEST_NOTICE }, { fallbackToDM: true })
        .catch((error: unknown) => log.error("inactive prompt notice failed", { error })),
    ]);
  });

  const uploadPolicy = mergeUploadPolicy(config.uploadPolicy);
  const maxBytes = uploadPolicy === "disabled" ? 0 : uploadPolicy.maxBytes;

  const channel = defineChannel<
    ChatSdkChannelState,
    ChatSdkChannelContext<TAdapters>,
    ChatSdkReceiveTarget,
    ChatSdkInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    preserveAuthAttributes: config.preserveAuthAttributes,
    uploadPolicy: config.uploadPolicy,
    fetchFile: async (url, context) => {
      const attachment = await fetchAttachment(bot, url, maxBytes);
      if (attachment !== null) return attachment;
      return config.fetchFile ? await config.fetchFile(url, context) : null;
    },
    state: initialState(),
    ...chatSdkInstrumentation,
    context(state) {
      return {
        bot,
        state,
        streaming,
        streamingEditIntervalMs,
        thread: threadFromState(
          bot,
          state,
          streamingEditIntervalMs,
          fallbackStreamingPlaceholderText,
        ),
      };
    },
    routes: adapterNames(config.adapters).flatMap((adapterName) => {
      const path = routeForAdapter(adapterName, config);
      const handler = async (
        request: Request,
        args: RouteHandlerArgs<ChatSdkChannelState>,
      ): Promise<Response> => {
        await initializeChat(bot);
        const webhook = bot.webhooks[adapterName];
        const ctx = new ContextContainer();
        ctx.setVirtualContext(ActiveWebhookKey, { from: args.from });
        return contextStorage.run(ctx, () =>
          webhook(request, {
            ...config.webhook,
            waitUntil(task: Promise<unknown>) {
              args.waitUntil(task);
            },
          }),
        );
      };
      return [GET<ChatSdkChannelState>(path, handler), POST<ChatSdkChannelState>(path, handler)];
    }),
    async receive({ message, target, ...send }, { from }) {
      const thread = serializeReceiveTarget(bot, target);
      const token = resolveChatSdkContinuationToken(target.continuationToken, thread.id);
      const spaceUnknown =
        target.thread === undefined && bot.getAdapter(thread.adapterName).isDM === undefined;
      return from(token).send(message, {
        ...send,
        state: { thread, ...(spaceUnknown && { spaceUnknown: true }) },
      });
    },
    deliver(
      payload,
      channel: ChatSdkChannelContext<TAdapters> & {
        readonly session: ChannelContext["session"];
      },
    ) {
      const sender = payload.auth !== undefined ? payload.auth : channel.session.auth.current;
      recordPrincipalUser(channel.state, sender, payload);
      recordPrincipalName(channel.state, sender, payload);
      recordLatestMessage(channel.state, payload);
      const answer = resolveInputAnswer(channel.state, payload);
      if (answer !== undefined)
        return { answers: parseAnswers([answer]), context: payload.context };
      const answers = payload.answers?.map((pressed) =>
        resolveCardActionAnswer(
          channel.state.pendingInputCards,
          pressed,
          settledInputCardsOf(channel.state),
        ),
      );
      return withUndeliveredReplyNote(
        channel.state,
        answers === undefined ? payload : { ...payload, answers: parseAnswers(answers) },
        SURFACE_NAME,
      );
    },
    events: mergedEvents,
  });

  return {
    bot,
    channel,
    send(message, options) {
      return bridgeSend(bot, message, options);
    },
    respond(answers, options) {
      return bridgeRespond(bot, answers, options);
    },
  };
}

function defaultEvents<TAdapters extends ChatSdkAdapters>(
  inputActionPrefix: string,
): ChatSdkChannelEvents<TAdapters> {
  type EventChannel = Parameters<
    NonNullable<ChatSdkChannelEvents<TAdapters>["interaction.opened"]>
  >[1]["channel"];

  async function showPrompt(channel: EventChannel, request: Interaction) {
    if (!channel.thread) return false;
    const posted = await channel.thread.post(renderInteractions([request], inputActionPrefix));
    if (!posted.id) return false;
    const currentToken = channel.continuation?.token;
    const threadId = channel.state.thread?.id;
    if (currentToken !== undefined && threadId !== undefined && currentToken !== threadId) {
      await channel.bot
        .getState()
        .set(chatSdkCardStateKey(threadId, posted.id), currentToken, CARD_TOKEN_TTL_MS);
    }
    channel.state.pendingInputCards = {
      ...channel.state.pendingInputCards,
      [posted.id]: { requests: [request], resolved: {} },
    };
  }

  async function clearAnsweredCards(
    event: { readonly resolutions: readonly RequestSettlement[] },
    channel: EventChannel,
  ) {
    const thread = channel.thread;
    if (!thread) return;
    for (const [messageId, card] of Object.entries(channel.state.pendingInputCards ?? {})) {
      const resolutions = event.resolutions.filter((resolution) =>
        card.requests.some((request) => request.interactionId === resolution.interactionId),
      );
      if (resolutions.length === 0) continue;
      const resolved = {
        ...card.resolved,
        ...Object.fromEntries(
          resolutions.map((resolution) => [resolution.interactionId, resolution]),
        ),
      };
      const { [messageId]: _, ...rest } = channel.state.pendingInputCards ?? {};
      const allResolved = card.requests.every(
        (request) => resolved[request.interactionId] !== undefined,
      );
      channel.state.pendingInputCards = allResolved
        ? rest
        : { ...rest, [messageId]: { requests: card.requests, resolved } };
      if (allResolved) {
        const settled = Object.entries({
          ...settledInputCardsOf(channel.state),
          [messageId]: card.requests.map((request) => ({
            interactionId: request.interactionId,
            optionIds: (request.request.options ?? []).map((option) => option.id),
          })),
        }).slice(-SETTLED_INPUT_CARDS_MAX);
        (channel.state as ChatSdkInternalState).settledInputCards = Object.fromEntries(settled);
        if (channel.state.thread?.id) {
          await channel.bot
            .getState()
            .delete(chatSdkCardStateKey(channel.state.thread.id, messageId))
            .catch(() => undefined);
        }
      }
      await editChatSdkMessage({
        message: renderInteractions(
          card.requests,
          inputActionPrefix,
          resolved,
          channel.state.namesByPrincipal,
        ),
        messageId,
        onError: (error) => {
          log.warn("answered input card edit failed", { error, messageId });
        },
        state: channel.state,
        thread,
      });
    }
  }

  const prompts = promptQueue(showPrompt);
  return {
    async "turn.started"(event, { channel, view }) {
      channel.state.pendingToolCallMessage = null;
      await closeActiveTextStream(channel.state);
      resetStream(channel.state);
      if (startsReplyTurn(event, view)) return;
      await safeStartTyping(channel.thread, "Working...");
    },
    async "model.settled"(_event, { channel }) {
      if (await closeActiveTextStream(channel.state)) resetStream(channel.state);
    },
    async "call.requested"({ data }, { channel }) {
      if ("callId" in data.owner) return;
      const buffered = channel.state.pendingToolCallMessage;
      channel.state.pendingToolCallMessage = null;
      if (buffered) {
        await safeStartTyping(channel.thread, truncate(buffered));
        return;
      }
      if (!showsActivity(data.capability)) return;
      const label = callLabel(data);
      await safeStartTyping(channel.thread, truncate(`${label}...`));
    },
    async "content.delta"({ data }, { channel }) {
      await applyStreamDelta(channel, data);
    },
    async "interaction.opened"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const signIns = chatSdkSignIns(channel);
      if (signIns !== undefined)
        await showSignIn(sessionTables(ctx.view), data.interactionId, signIns);
    },
    async "interaction.settled"(event, ctx) {
      const { data } = event;
      const { channel } = ctx;
      const signIns = chatSdkSignIns(channel);
      if (signIns !== undefined) await settleSignIn(sessionTables(ctx.view), data, signIns);
      const resolution = requestSettlementOf(sessionTables(ctx.view), data);
      if (resolution !== undefined)
        await clearAnsweredCards({ resolutions: [resolution] }, channel);
    },
    committed: prompts,
    async "content.completed"({ data }, { channel, session }) {
      if (data.kind !== "text") return;
      const text = typeof data.value === "string" ? data.value : "";
      if (contentPhase(data.phase) === "narration") {
        channel.state.pendingToolCallMessage = text ? (firstNonEmptyLine(text) ?? null) : null;
        if (text) {
          await ignoreNotImplemented(() => finalizeStream(channel, data.partId, text, false));
        } else {
          await closeActiveTextStream(channel.state);
          resetStream(channel.state);
        }
        return;
      }
      channel.state.pendingToolCallMessage = null;
      if (!text) {
        await closeActiveTextStream(channel.state);
        resetStream(channel.state);
        return;
      }
      try {
        await finalizeStream(channel, data.partId, text, true);
      } catch (error) {
        await reportUndeliveredReply(
          {
            log,
            name: SURFACE_NAME,
            post: async (notice) => channel.thread?.post(notice),
            state: channel.state,
          },
          session.turn.id,
          error,
        );
      }
    },
    async "turn.settled"({ data }, { channel }) {
      await closeActiveTextStream(channel.state);
      const notice = failureNotice(data, "turn");
      if (notice !== undefined) await channel.thread?.post(notice);
    },
    async "session.ended"({ data }, { channel }) {
      await closeActiveTextStream(channel.state);
      const notice = failureNotice(data, { restart: "message" });
      if (notice !== undefined) await channel.thread?.post(notice);
    },
  };
}

async function safeStartTyping(thread: Thread | null, status?: string): Promise<void> {
  if (!thread) return;
  await ignoreNotImplemented(() => thread.startTyping(status));
}

async function retireInputCard(
  thread: Pick<Thread, "adapter" | "id">,
  messageId: string,
  label: string,
): Promise<void> {
  await ignoreNotImplemented(() =>
    thread.adapter.editMessage(thread.id, messageId, renderRetiredInputRequest(label)),
  );
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function truncate(text: string, max = MAX_TYPING_STATUS): string {
  return truncateText(text, max, "\u2026");
}

async function bridgeSend<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  message: MessageContent,
  options: ChatSdkSendOptions,
): Promise<Delivery> {
  const from = activeFrom("send");
  const {
    adapterName,
    auth,
    continuationToken,
    inputAnswer,
    thread: threadInput,
    ...sendOptions
  } = options;
  const thread = serializeThread(bot, threadInput, adapterName);
  const token = resolveChatSdkContinuationToken(continuationToken, thread.id);
  const state: ChatSdkDeliveryState = { thread };
  if (inputAnswer !== undefined) state.inputAnswer = inputAnswer;
  return from(token).send(message, {
    ...sendOptions,
    auth: auth ?? null,
    state,
  });
}

async function bridgeRespond<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  answers: readonly Answer[],
  options: ChatSdkRespondOptions,
  state?: Partial<ChatSdkDeliveryState>,
): Promise<Delivery> {
  const from = activeFrom("respond");
  const { adapterName, auth, continuationToken, thread: threadInput, ...respondOptions } = options;
  const thread = serializeThread(bot, threadInput, adapterName);
  const token = resolveChatSdkContinuationToken(continuationToken, thread.id);
  return from(token).respond(parseAnswers(answers), {
    ...respondOptions,
    auth: auth ?? null,
    ...(state !== undefined && { state }),
  });
}

function chatSdkCardStateKey(threadId: string, messageId: string): string {
  return `eve:card-token:${encodeURIComponent(threadId)}:${encodeURIComponent(messageId)}`;
}

function resolveChatSdkContinuationToken(override: string | undefined, fallback: string): string {
  if (override === undefined) return fallback;
  const trimmed = override.trim();
  if (trimmed.length === 0) {
    throw new Error("chatSdkChannel: continuationToken must be a non-empty string.");
  }
  return trimmed;
}

function recordPrincipalUser(
  state: ChatSdkChannelState,
  caller: SessionAuthContext | null,
  payload: ChannelDelivery<ChatSdkChannelState>,
): void {
  if (caller === null) return;
  const thread = payload.state?.thread;
  const author = thread?.currentMessage?.author;
  if (author === undefined || author.isBot === true || author.isMe) return;
  const recorded = state.usersByPrincipal?.[caller.principalId];
  if (recorded === author.userId || recorded === null) return;
  state.usersByPrincipal = {
    ...state.usersByPrincipal,
    [caller.principalId]: recorded === undefined ? author.userId : null,
  };
}

function recordLatestMessage(
  state: ChatSdkChannelState,
  payload: ChannelDelivery<ChatSdkChannelState>,
): void {
  const message = payload.state?.thread?.currentMessage;
  if (message === undefined || message.author.isMe) return;
  state.latestMessageId = message.id;
}

interface ChatSdkInternalState extends ChatSdkChannelState {
  settledInputCards?: Record<string, readonly SettledCardRequest[]>;
}

function settledInputCardsOf(
  state: ChatSdkChannelState,
): Record<string, readonly SettledCardRequest[]> | undefined {
  return (state as ChatSdkInternalState).settledInputCards;
}

interface ChatSdkDeliveryState extends ChatSdkChannelState {
  inputAnswer?: ChatSdkInputAnswer;
  responderName?: string;
}

function chatSdkUserName(user: {
  readonly fullName?: string;
  readonly userName?: string;
}): string | undefined {
  return user.fullName || user.userName || undefined;
}

function recordPrincipalName(
  state: ChatSdkChannelState,
  caller: SessionAuthContext | null,
  payload: ChannelDelivery<ChatSdkChannelState>,
): void {
  if (caller === null) return;
  const delivered = payload.state as Partial<ChatSdkDeliveryState> | undefined;
  const author =
    payload.message === undefined ? undefined : delivered?.thread?.currentMessage?.author;
  const name =
    delivered?.responderName ??
    (author === undefined || author.isBot === true || author.isMe
      ? undefined
      : chatSdkUserName(author));
  if (name === undefined || state.namesByPrincipal?.[caller.principalId] === name) return;
  state.namesByPrincipal = {
    ...state.namesByPrincipal,
    [caller.principalId]: name,
  };
}

function resolveInputAnswer(
  state: ChatSdkChannelState,
  payload: ChannelDelivery<ChatSdkChannelState>,
): Answer | undefined {
  const answer = (payload.state as Partial<ChatSdkDeliveryState> | undefined)?.inputAnswer;
  if (answer === undefined) return undefined;
  const card = state.pendingInputCards?.[answer.messageId];
  const request = card?.requests.find(
    (candidate) =>
      card.resolved[candidate.interactionId] === undefined &&
      candidate.request.kind !== "sign-in" &&
      candidate.request.options?.some((option) => option.id === answer.optionId) === true,
  );
  return request === undefined
    ? undefined
    : { optionId: answer.optionId, interactionId: request.interactionId };
}

function activeFrom(operation: "respond" | "send"): ChannelFrom<ChatSdkChannelState> {
  const active = contextStorage.getStore()?.get(ActiveWebhookKey);
  if (!active) {
    throw new Error(
      `chatSdkChannel().${operation} can only run during a Chat SDK webhook handler for this bridge.`,
    );
  }
  return active.from;
}

async function initializeChat<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
): Promise<void> {
  const pending = bot.initialize();
  const attempt: unknown = Reflect.get(bot, "initPromise");
  try {
    await pending;
  } catch (error) {
    if (attempt != null && Reflect.get(bot, "initPromise") === attempt) {
      Reflect.set(bot, "initPromise", null);
    }
    throw error;
  }
}

function initialState(): ChatSdkChannelState {
  return { pendingAuthMessageIds: {}, thread: null };
}

async function fetchAttachment<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  url: string,
  maxBytes: number,
): Promise<FetchFileResult | null> {
  const ref = parseChatSdkFileRef(new URL(url));
  if (ref === null) return null;
  await initializeChat(bot);
  const rehydrated = bot.getAdapter(ref.adapter).rehydrateAttachment?.(ref.attachment);
  if (rehydrated?.fetchData === undefined) {
    throw new EveAttachmentError({
      adapterKind: "chat-sdk",
      kind: "resolver-threw",
      message: `the ${ref.adapter} adapter can't download it after the webhook returns.`,
    });
  }
  const declaredSize = rehydrated.size ?? ref.attachment.size;
  if (declaredSize !== undefined && declaredSize > maxBytes) {
    throw overLimit(maxBytes, "chat-sdk");
  }
  let data: Buffer | ArrayBuffer;
  try {
    data = await rehydrated.fetchData();
  } catch (cause) {
    if (cause instanceof EveAttachmentError) throw cause;
    throw new EveAttachmentError({
      adapterKind: "chat-sdk",
      cause,
      kind: "resolver-threw",
      message: `the ${ref.adapter} download failed.`,
    });
  }
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  assertWithinLimit(bytes, maxBytes, "chat-sdk");
  return { bytes, mediaType: ref.attachment.mimeType };
}

function threadFromState<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  state: ChatSdkChannelState,
  streamingUpdateIntervalMs: number,
  fallbackStreamingPlaceholderText: string | null,
): Thread | null {
  if (!state.thread) return null;
  try {
    const serialized = state.thread;
    return new ThreadImpl({
      adapter: bot.getAdapter(serialized.adapterName),
      channelId: serialized.channelId,
      channelVisibility: serialized.channelVisibility,
      currentMessage: serialized.currentMessage
        ? Message.fromJSON(serialized.currentMessage)
        : undefined,
      fallbackStreamingPlaceholderText,
      id: serialized.id,
      isDM: serialized.isDM,
      stateAdapter: bot.getState(),
      streamingUpdateIntervalMs,
    });
  } catch (error) {
    log.warn("failed to rebuild Chat SDK thread from channel state", { error });
    return null;
  }
}

function serializeReceiveTarget<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  target: ChatSdkReceiveTarget,
): SerializedThread {
  if (target.thread) return target.thread;
  if (!target.threadId) {
    throw new Error("chatSdkChannel().receive requires target.thread or target.threadId.");
  }
  return serializeThread(bot, target.threadId, target.adapterName);
}

function serializeThread<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  thread: SerializedThread | Thread | string,
  adapterName?: string,
): SerializedThread {
  if (typeof thread === "string") {
    const resolvedAdapterName = adapterName ?? inferAdapterName(thread);
    const adapter = bot.getAdapter(resolvedAdapterName);
    return {
      _type: "chat:Thread",
      adapterName: resolvedAdapterName,
      channelId: adapter.channelIdFromThreadId(thread),
      channelVisibility: adapter.getChannelVisibility?.(thread),
      id: thread,
      isDM: adapter.isDM?.(thread) ?? false,
    };
  }
  if (isSerializedThread(thread)) return thread;
  return thread.toJSON();
}

function isSerializedThread(value: SerializedThread | Thread): value is SerializedThread {
  return "_type" in value && value._type === "chat:Thread";
}

function inferAdapterName(threadId: string): string {
  const separator = threadId.indexOf(":");
  if (separator <= 0) {
    throw new Error("chatSdkChannel string thread references require options.adapterName.");
  }
  return threadId.slice(0, separator);
}

function adapterNames<TAdapters extends ChatSdkAdapters>(
  adapters: TAdapters,
): Extract<keyof TAdapters, string>[] {
  return Object.keys(adapters) as Extract<keyof TAdapters, string>[];
}

function routeForAdapter<TAdapters extends ChatSdkAdapters>(
  adapterName: Extract<keyof TAdapters, string>,
  config: ChatSdkChannelConfig<TAdapters>,
): string {
  const override = config.routes?.[adapterName];
  if (override) return override;
  const route = config.route ?? DEFAULT_ROUTE;
  return `${route.replace(/\/$/u, "")}/${adapterName}`;
}
