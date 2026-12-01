import type {
  ChannelFrom,
  ChannelRespondOptions,
  ChannelSendOptions,
} from "#channel/channel-operations.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import {
  optionStyle,
  requestSettlementOf,
  type Interaction,
  type RequestSettlement,
} from "#channel/interaction-prompts.js";
import { promptQueue, type PromptQueueState } from "#channel/prompt-queue.js";
import { renderTextInteraction } from "#channel/resolve-text.js";
import { resolvedPromptLabel, responderName } from "#channel/resolved-prompt.js";
import {
  postedIn,
  settleSignIn,
  showSignIn,
  signInChallengeText,
  type SignInSurface,
} from "#channel/sign-in.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import {
  Actions,
  Button,
  Card,
  CardText,
  Chat,
  Message,
  ThreadImpl,
  type ActionEvent,
  type Adapter,
  type Attachment,
  type CardChild,
  type ChatConfig,
  type SerializedThread,
  type Thread,
  type WebhookOptions,
} from "#compiled/chat/index.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { assertWithinLimit } from "#internal/attachments/limited-read.js";
import { createLogger, logError } from "#internal/logging.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import { callLabel, showsActivity } from "#protocol/session-projection/selectors.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import {
  encodeChatSdkFileRef,
  parseChatSdkFileRef,
} from "#public/channels/chat-sdk/attachment-refs.js";
import { failureNotice } from "#public/channels/reply.js";
import { wrapAttachmentError } from "#public/channels/shared/attachments.js";
import { recordPrincipalName } from "#public/channels/shared/platform.js";
import {
  reportUndeliveredReply,
  withUndeliveredReplyNote,
  type UndeliveredReplyState,
} from "#public/channels/undelivered-reply.js";
import { DEFAULT_UPLOAD_POLICY } from "#public/channels/upload-policy.js";
import {
  defineChannel,
  GET,
  POST,
  type Channel,
  type ChannelContinuationOps,
  type ChannelEvents,
  type Delivery,
  type RouteHandlerArgs,
} from "#public/definitions/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type { FetchFileResult } from "#shared/channel-definition.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
import type {
  AudienceContext,
  ConversationSpace,
  ConversationSpaceContext,
} from "#shared/conversation-context.js";
import { parseAnswers, type Answer, type StrictAnswers } from "#shared/input.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";

const log = createLogger("chat-sdk.channel");
const authLog = createLogger("chat-sdk.authorization");
const SURFACE_NAME = "this chat";
const FREEFORM_HINT = "Reply with your answer.";

type ChatSdkAdapters = Record<string, Adapter>;
const ActiveWebhookKey = new ContextKey<{ readonly from: ChannelFrom<ChatSdkChannelState> }>(
  "chat-sdk.active-webhook",
);

/** Durable Chat SDK thread state. */
export interface ChatSdkChannelState
  extends Record<string, unknown>, PromptQueueState, UndeliveredReplyState {
  thread: SerializedThread | null;
  spaceUnknown?: boolean;
  anchorMessageId?: string | null;
  streamText?: string | null;
  shownText?: string | null;
  editSupported?: boolean;
  lastEditAtMs?: number | null;
  pendingToolCallMessage?: string | null;
  pendingAuthMessageIds?: Record<string, string>;
  /** Chat SDK user behind each principal so sign-in can reach them privately. */
  usersByPrincipal?: Record<string, string | null>;
  namesByPrincipal?: Record<string, string>;
  pendingInputCards?: Record<string, ChatSdkPendingInputCard>;
  streamPartId?: string | null;
  /** Id of the latest message someone other than the bot sent in the thread. */
  latestMessageId?: string;
}

/** One posted card's requests and the resolutions eve has reported for them so far. */
export interface ChatSdkPendingInputCard {
  readonly requests: readonly Interaction[];
  readonly resolved: Readonly<Record<string, RequestSettlement>>;
}

/** Thread selector accepted by `chatSdkChannel().receive`. */
export interface ChatSdkReceiveTarget {
  readonly adapterName?: string;
  readonly thread?: SerializedThread;
  readonly threadId?: string;
}

/** Channel-owned metadata exposed to eve instrumentation. */
export interface ChatSdkInstrumentationMetadata extends Record<string, unknown> {
  readonly adapterName: string | null;
  readonly channelId: string | null;
  readonly isDM: boolean | null;
  readonly threadId: string | null;
}

/** Per-session context passed to `chatSdkChannel({ events })` handlers. */
export interface ChatSdkChannelContext<TAdapters extends ChatSdkAdapters = ChatSdkAdapters> {
  readonly bot: Chat<TAdapters>;
  readonly thread: Thread | null;
  state: ChatSdkChannelState;
  /** Whether streamed deltas are delivered via a post+edit fallback. */
  readonly streaming: boolean;
  /** Minimum interval between streaming edits, in ms. */
  readonly streamingEditIntervalMs: number;
}

/** Event-handler context for `chatSdkChannel`, including continuation routing. */
export interface ChatSdkEventContext<TAdapters extends ChatSdkAdapters = ChatSdkAdapters>
  extends ChatSdkChannelContext<TAdapters>, ChannelContinuationOps {}

/** Per-event handlers for `chatSdkChannel({ events })`. */
export type ChatSdkChannelEvents<TAdapters extends ChatSdkAdapters = ChatSdkAdapters> =
  ChannelEvents<ChatSdkChannelContext<TAdapters>>;

interface ChatSdkThreadOptions {
  readonly auth?: SessionAuthContext | null;
  readonly thread: SerializedThread | Thread | string;
  readonly adapterName?: string;
}

/** Options for `bridge.send`: channel send options plus the thread. */
export interface ChatSdkSendOptions extends ChatSdkThreadOptions, Omit<ChannelSendOptions, "auth"> {
  /** Answers a pending input card posted as `messageId` with `optionId`. */
  readonly inputAnswer?: ChatSdkInputAnswer;
  /** Controls how this input interacts with an active eve turn on the same thread. */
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

/** Configuration for {@link chatSdkChannel}. */
export interface ChatSdkChannelConfig<
  TAdapters extends ChatSdkAdapters = ChatSdkAdapters,
> extends Omit<ChatConfig<TAdapters>, "adapters"> {
  /** Map of Chat SDK adapter name to adapter instance. */
  readonly adapters: TAdapters;
  /** Base route for generated adapter webhooks. Defaults to `/eve/v1`. */
  readonly route?: string;
  /** Per-adapter route overrides. */
  readonly routes?: Partial<Record<Extract<keyof TAdapters, string>, string>>;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Extra Chat SDK webhook options. eve owns `waitUntil`. */
  readonly webhook?: Omit<WebhookOptions, "waitUntil">;
  /** Optional eve event handlers. Supplied handlers replace built-in defaults. */
  readonly events?: ChatSdkChannelEvents<TAdapters>;
  /** Prefix for default eve HITL button action ids. Defaults to `eve_input:`. */
  readonly inputActionPrefix?: string;
  /** Auth resolver for default HITL button clicks. Defaults to `null`. */
  readonly resolveInputAuth?: (
    event: ActionEvent,
  ) => SessionAuthContext | null | Promise<SessionAuthContext | null>;
  /** Whether default handlers stream output via post+edit. Defaults to `true`. */
  readonly streaming?: boolean;
  /** Minimum interval between streaming edits, in ms. Defaults to `1000`. */
  readonly streamingEditIntervalMs?: number;
}

/** Concrete channel value returned on `bridge.channel`. */
export interface ChatSdkChannel extends Channel<
  ChatSdkChannelState,
  ChatSdkReceiveTarget,
  ChatSdkInstrumentationMetadata
> {}

/** Return value of {@link chatSdkChannel}. */
export interface ChatSdkChannelBridge<TAdapters extends ChatSdkAdapters = ChatSdkAdapters> {
  readonly bot: Chat<TAdapters>;
  readonly channel: ChatSdkChannel;
  /** Starts or resumes an eve session from inside a Chat SDK webhook handler. */
  send(message: MessageContent, options: ChatSdkSendOptions): Promise<Delivery>;
  /** Answers pending input requests on the thread's session from inside a webhook handler. */
  respond<const TResponses extends readonly Answer[]>(
    answers: StrictAnswers<TResponses>,
    options: ChatSdkRespondOptions,
  ): Promise<Delivery>;
}

/** True when `error` signals a Chat SDK operation the active adapter does not support. */
export function isNotImplemented(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "NotImplementedError" ||
      (error as { code?: unknown }).code === "NOT_IMPLEMENTED")
  );
}

/** Converts a Chat SDK `Message` into the input shape `chatSdkChannel().send` accepts. */
export function messageContentOf(message: Message): MessageContent {
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return message.text;
  const adapter = message.threadId.split(":")[0]!;
  return [
    ...(message.text ? [{ text: message.text, type: "text" as const }] : []),
    ...attachments.map((a: Attachment): MessagePart => {
      const mediaType = a.mimeType ?? "application/octet-stream";
      if (a.fetchData === undefined) {
        return a.url
          ? { data: new URL(a.url), filename: a.name, mediaType, type: "file" }
          : {
              text: `Attachment ${a.name ?? "file"} was not retrieved: the platform did not provide a download for it.`,
              type: "text",
            };
      }
      if (a.size !== undefined && a.size > DEFAULT_UPLOAD_POLICY.maxBytes) {
        return {
          text: `Attachment ${a.name ?? "file"} was not retrieved: it is over the upload limit.`,
          type: "text",
        };
      }
      return {
        data: encodeChatSdkFileRef({ adapter, attachment: a }),
        filename: a.name,
        mediaType,
        type: "file",
      };
    }),
  ];
}

const channelVisibility = (thread: SerializedThread | null): "public" | "private" | undefined =>
  thread?.channelVisibility === "workspace"
    ? "public"
    : thread?.channelVisibility === "private" || thread?.channelVisibility === "external"
      ? "private"
      : undefined;

export const chatSdkInstrumentation = {
  audience: ({ state: { thread } }: AudienceContext<ChatSdkChannelState>): ChannelAudience =>
    thread?.isDM === true ? "private" : (channelVisibility(thread) ?? "unknown"),
  space: ({
    state,
  }: ConversationSpaceContext<ChatSdkChannelState>): ConversationSpace | undefined => {
    const thread = state.thread;
    if (state.spaceUnknown === true || !thread?.channelId) return undefined;
    const prefix = `${thread.adapterName}:`;
    const id = thread.channelId.startsWith(prefix) ? thread.channelId : prefix + thread.channelId;
    if (thread.isDM) return { id, type: "direct", visibility: "private" };
    const visibility = channelVisibility(thread);
    return { id, type: "shared", ...(visibility && { visibility }) };
  },
  metadata: ({ thread }: ChatSdkChannelState): ChatSdkInstrumentationMetadata => ({
    adapterName: thread?.adapterName ?? null,
    channelId: thread?.channelId ?? null,
    isDM: thread?.isDM ?? null,
    threadId: thread?.id ?? null,
  }),
} as const;

interface ChatSdkDeliveryState extends ChatSdkChannelState {
  inputAnswer?: ChatSdkInputAnswer;
  responderName?: string;
}

/** Creates an eve channel backed by one Chat SDK runtime and its adapters. */
export function chatSdkChannel<TAdapters extends ChatSdkAdapters>(
  config: ChatSdkChannelConfig<TAdapters>,
): ChatSdkChannelBridge<TAdapters> {
  const bot = new Chat<TAdapters>(config as ChatConfig<TAdapters>);
  const inputActionPrefix = config.inputActionPrefix ?? "eve_input:";
  const streaming = config.streaming ?? true;
  const streamingEditIntervalMs = config.streamingEditIntervalMs ?? 1_000;

  const activeThread = (op: "respond" | "send", opts: ChatSdkThreadOptions) => {
    const active = contextStorage.getStore()?.get(ActiveWebhookKey);
    if (!active) {
      throw new Error(
        `chatSdkChannel().${op} can only run during a Chat SDK webhook handler for this bridge.`,
      );
    }
    return { from: active.from, thread: serializeThread(bot, opts.thread, opts.adapterName) };
  };

  const send = (message: MessageContent, options: ChatSdkSendOptions) => {
    const { adapterName: _, auth, inputAnswer, thread: _t, ...rest } = options;
    const { from, thread } = activeThread("send", options);
    const state: ChatSdkDeliveryState = { thread, ...(inputAnswer && { inputAnswer }) };
    return from(thread.id).send(message, { ...rest, auth: auth ?? null, state });
  };

  const respond = (
    answers: readonly Answer[],
    options: ChatSdkRespondOptions,
    state?: Partial<ChatSdkDeliveryState>,
  ) => {
    const { adapterName: _, auth, thread: _t, ...rest } = options;
    const { from, thread } = activeThread("respond", options);
    return from(thread.id).respond(parseAnswers(answers), {
      ...rest,
      auth: auth ?? null,
      ...(state && { state }),
    });
  };

  bot.onAction(async (event: ActionEvent) => {
    const response = decodeInputAction(event.actionId, inputActionPrefix, event.value);
    if (!response) return;
    const { thread } = event;
    if (!thread)
      throw new Error(
        "chatSdkChannel input actions require a thread on the Chat SDK action event.",
      );
    const auth = config.resolveInputAuth ? await config.resolveInputAuth(event) : null;
    const answer = await respondOrRetireInactivePrompt(
      () =>
        respond(
          [response],
          { auth, thread: thread.toJSON() },
          { responderName: event.user.fullName || event.user.userName || undefined },
        ),
      {
        retirePrompt: async (label) => {
          try {
            await thread.adapter.editMessage(thread.id, event.messageId, {
              card: Card({ children: [CardText(label)] }),
              fallbackText: label,
            });
          } catch (error) {
            if (!isNotImplemented(error)) throw error;
          }
        },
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

  const channel = defineChannel<
    ChatSdkChannelState,
    ChatSdkChannelContext<TAdapters>,
    ChatSdkReceiveTarget,
    ChatSdkInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    fetchFile: (url) => fetchAttachment(bot, url),
    state: { pendingAuthMessageIds: {}, thread: null },
    ...chatSdkInstrumentation,
    context: (state) => ({
      bot,
      state,
      streaming,
      streamingEditIntervalMs,
      thread: threadFromState(bot, state),
    }),
    routes: (Object.keys(config.adapters) as Extract<keyof TAdapters, string>[]).flatMap(
      (adapterName) => {
        const path =
          config.routes?.[adapterName] ??
          `${(config.route ?? "/eve/v1").replace(/\/$/u, "")}/${adapterName}`;
        const handler = async (request: Request, args: RouteHandlerArgs<ChatSdkChannelState>) => {
          const ctx = new ContextContainer();
          ctx.setVirtualContext(ActiveWebhookKey, { from: args.from });
          return contextStorage.run(ctx, () =>
            bot.webhooks[adapterName](request, {
              ...config.webhook,
              waitUntil: (task: Promise<unknown>) => args.waitUntil(task),
            }),
          );
        };
        return [GET<ChatSdkChannelState>(path, handler), POST<ChatSdkChannelState>(path, handler)];
      },
    ),
    async receive({ message, target, ...rest }, { from }) {
      if (!target.thread && !target.threadId) {
        throw new Error("chatSdkChannel().receive requires target.thread or target.threadId.");
      }
      const thread = target.thread ?? serializeThread(bot, target.threadId!, target.adapterName);
      const spaceUnknown =
        target.thread === undefined && bot.getAdapter(thread.adapterName).isDM === undefined;
      return from(thread.id).send(message, {
        ...rest,
        state: { thread, ...(spaceUnknown && { spaceUnknown: true }) },
      });
    },
    deliver(
      payload,
      ctx: ChatSdkChannelContext<TAdapters> & { readonly session: ChannelContext["session"] },
    ) {
      const sender = payload.auth !== undefined ? payload.auth : ctx.session.auth.current;
      recordDeliveryMetadata(ctx.state, sender, payload);
      const answer = resolveInputAnswer(ctx.state, payload);
      return answer !== undefined
        ? { answers: parseAnswers([answer]), context: payload.context }
        : withUndeliveredReplyNote(ctx.state, payload, SURFACE_NAME);
    },
    events: { ...defaultEvents<TAdapters>(inputActionPrefix), ...config.events },
  });

  return { bot, channel, send, respond };
}

function chatSdkSignIns(channel: ChatSdkChannelContext): SignInSurface | undefined {
  const { thread } = channel;
  if (!thread) return undefined;
  const post = async (markdown: string) => (await thread.post({ markdown })).id || undefined;
  return {
    private: thread.isDM,
    postChallenge: (signIn) => post(signInChallengeText(signIn)),
    async deliverPrivately(signIn) {
      const userId = signIn.principalId && channel.state.usersByPrincipal?.[signIn.principalId];
      if (typeof userId !== "string") return false;
      try {
        return (
          (await thread.postEphemeral(
            userId,
            { markdown: signInChallengeText(signIn) },
            { fallbackToDM: true },
          )) !== null
        );
      } catch (error) {
        if (!isNotImplemented(error))
          logError(authLog, "failed to deliver sign-in privately", error, { threadId: thread.id });
        return false;
      }
    },
    post,
    async edit(messageId, markdown) {
      if (!(await tryEditMessage(channel, thread, messageId, { markdown })))
        await thread.post({ markdown });
    },
    typing: (status) => safeStartTyping(thread, status),
    posted: postedIn(channel.state, "pendingAuthMessageIds"),
  };
}

function defaultEvents<TAdapters extends ChatSdkAdapters>(
  inputActionPrefix: string,
): ChatSdkChannelEvents<TAdapters> {
  return {
    async "turn.started"(_event, { channel }) {
      channel.state.pendingToolCallMessage = null;
      clearStream(channel.state);
      await safeStartTyping(channel.thread, "Working...");
    },
    async "call.requested"({ data }, { channel }) {
      if ("callId" in data.owner) return;
      const buffered = channel.state.pendingToolCallMessage;
      channel.state.pendingToolCallMessage = null;
      const status = buffered ?? (showsActivity(data.capability) ? `${callLabel(data)}...` : null);
      if (status)
        await safeStartTyping(
          channel.thread,
          status.length <= 80 ? status : `${status.slice(0, 79)}\u2026`,
        );
    },
    async "content.delta"({ data }, { channel }) {
      if (!channel.thread || !channel.streaming || channel.state.editSupported === false) return;
      const streaming = channel.state.streamPartId === data.partId;
      if (data.kind === undefined ? !streaming : data.kind !== "text") return;
      const message = ((streaming ? channel.state.streamText : null) ?? "") + data.delta;
      if (!message) return;
      channel.state.streamText = message;
      const anchor = channel.state.anchorMessageId;
      if (!anchor || !streaming) {
        const sent = await channel.thread.post({ markdown: message });
        Object.assign(channel.state, {
          anchorMessageId: sent.id,
          lastEditAtMs: Date.now(),
          shownText: message,
          streamPartId: data.partId,
        });
        return;
      }
      if (Date.now() - (channel.state.lastEditAtMs ?? 0) < channel.streamingEditIntervalMs) return;
      if (await tryEditMessage(channel, channel.thread, anchor, { markdown: message })) {
        channel.state.shownText = message;
        channel.state.lastEditAtMs = Date.now();
      }
    },
    async "interaction.opened"({ data }, ctx) {
      const signIns = chatSdkSignIns(ctx.channel);
      if (signIns) await showSignIn(sessionTables(ctx.view), data.interactionId, signIns);
    },
    async "interaction.settled"({ data }, ctx) {
      const signIns = chatSdkSignIns(ctx.channel);
      if (signIns) await settleSignIn(sessionTables(ctx.view), data, signIns);
      const resolution = requestSettlementOf(sessionTables(ctx.view), data);
      const thread = ctx.channel.thread;
      if (!resolution || !thread) return;
      for (const [messageId, card] of Object.entries(ctx.channel.state.pendingInputCards ?? {})) {
        if (!card.requests.some((r) => r.interactionId === resolution.interactionId)) continue;
        const resolved = { ...card.resolved, [resolution.interactionId]: resolution };
        const { [messageId]: _, ...rest } = ctx.channel.state.pendingInputCards ?? {};
        ctx.channel.state.pendingInputCards = card.requests.every(
          (r) => resolved[r.interactionId] !== undefined,
        )
          ? rest
          : { ...rest, [messageId]: { requests: card.requests, resolved } };
        if (ctx.channel.state.editSupported === false) continue;
        try {
          await tryEditMessage(
            ctx.channel,
            thread,
            messageId,
            renderInteractions(
              card.requests,
              inputActionPrefix,
              resolved,
              ctx.channel.state.namesByPrincipal,
            ),
          );
        } catch (error) {
          log.warn("answered input card edit failed", { error, messageId });
        }
      }
    },
    committed: promptQueue(
      async (channel: ChatSdkChannelContext<TAdapters>, request: Interaction) => {
        if (!channel.thread) return false;
        const posted = await channel.thread.post(renderInteractions([request], inputActionPrefix));
        if (posted.id) {
          channel.state.pendingInputCards = {
            ...channel.state.pendingInputCards,
            [posted.id]: { requests: [request], resolved: {} },
          };
        }
      },
    ),
    async "content.completed"({ data }, { channel, session }) {
      if (data.kind !== "text") return;
      const text = typeof data.value === "string" ? data.value : "";
      const narration = contentPhase(data.phase) === "narration";
      channel.state.pendingToolCallMessage =
        narration && text
          ? (text
              .split(/\r?\n/u)
              .map((l) => l.trim())
              .find(Boolean) ?? null)
          : null;
      if (!text) {
        clearStream(channel.state);
        return;
      }
      try {
        const { anchorMessageId: anchor, shownText } = channel.state;
        clearStream(channel.state);
        if (!channel.thread) return;
        if (!anchor) {
          if (!narration) await channel.thread.post({ markdown: text });
        } else if (shownText !== text) {
          try {
            await channel.thread.adapter.editMessage(channel.thread.id, anchor, { markdown: text });
          } catch (error) {
            if (isNotImplemented(error)) channel.state.editSupported = false;
            throw error;
          }
        }
      } catch (error) {
        if (narration) {
          if (!isNotImplemented(error)) throw error;
          return;
        }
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
      const notice = failureNotice(data, "turn");
      if (notice !== undefined) await channel.thread?.post(notice);
    },
    async "session.ended"({ data }, { channel }) {
      const notice = failureNotice(data, { restart: "message" });
      if (notice !== undefined) await channel.thread?.post(notice);
    },
  };
}

function renderInteractions(
  requests: readonly Interaction[],
  prefix: string,
  resolved: Readonly<Record<string, RequestSettlement>> = {},
  names?: Readonly<Record<string, string>>,
) {
  const outcome = (r: Interaction) =>
    resolved[r.interactionId] === undefined
      ? undefined
      : resolvedPromptLabel(
          resolved[r.interactionId]!,
          r.request.options,
          responderName(names, resolved[r.interactionId]!),
        );
  return {
    card: Card({
      children: requests.flatMap((r): CardChild[] => {
        const label = outcome(r);
        if (label !== undefined) return [CardText(r.request.prompt), CardText(label)];
        const opts = r.request.options;
        if (!opts?.length) return [CardText(r.request.prompt), CardText(FREEFORM_HINT)];
        return [
          CardText(r.request.prompt),
          Actions(
            opts.map((o) =>
              Button({
                id: `${prefix}${encodeURIComponent(r.interactionId)}:${encodeURIComponent(o.id)}`,
                label: o.label,
                style: optionStyle(o),
                value: o.id,
              }),
            ),
          ),
          ...(r.request.allowFreeform === true ? [CardText("Or reply with your own answer.")] : []),
        ];
      }),
    }),
    fallbackText: requests
      .map((r) => {
        const label = outcome(r);
        if (label !== undefined) return `${r.request.prompt}\n\n${label}`;
        const hint = !r.request.options?.length
          ? FREEFORM_HINT
          : r.request.allowFreeform === true
            ? "Reply with a number, or with your own answer."
            : "Reply with a number to choose.";
        return `${renderTextInteraction(r.request)}\n\n${hint}`;
      })
      .join("\n\n"),
  };
}

function decodeInputAction(
  actionId: string,
  prefix: string,
  value: string | undefined,
): { interactionId: string; optionId: string } | null {
  if (!actionId.startsWith(prefix)) return null;
  const encoded = actionId.slice(prefix.length);
  const sep = encoded.indexOf(":");
  if (sep <= 0) return null;
  try {
    return {
      interactionId: decodeURIComponent(encoded.slice(0, sep)),
      optionId: value ?? decodeURIComponent(encoded.slice(sep + 1)),
    };
  } catch {
    return null;
  }
}

async function tryEditMessage(
  channel: ChatSdkChannelContext,
  thread: Thread,
  messageId: string,
  content: Parameters<Adapter["editMessage"]>[2],
): Promise<boolean> {
  try {
    await thread.adapter.editMessage(thread.id, messageId, content);
    return true;
  } catch (error) {
    if (!isNotImplemented(error)) throw error;
    channel.state.editSupported = false;
    return false;
  }
}

async function safeStartTyping(thread: Thread | null, status?: string): Promise<void> {
  if (!thread) return;
  try {
    await thread.startTyping(status);
  } catch (error) {
    if (!isNotImplemented(error)) throw error;
  }
}

function clearStream(state: ChatSdkChannelState): void {
  Object.assign(state, {
    anchorMessageId: null,
    lastEditAtMs: null,
    shownText: null,
    streamPartId: null,
    streamText: null,
  });
}

function recordDeliveryMetadata(
  state: ChatSdkChannelState,
  caller: SessionAuthContext | null,
  payload: ChannelDelivery<ChatSdkChannelState>,
): void {
  const delivered = payload.state as Partial<ChatSdkDeliveryState> | undefined;
  const currentMessage = delivered?.thread?.currentMessage;
  if (currentMessage && !currentMessage.author.isMe) state.latestMessageId = currentMessage.id;
  if (!caller) return;
  const author = currentMessage?.author;
  if (author && author.isBot !== true && !author.isMe) {
    const recorded = state.usersByPrincipal?.[caller.principalId];
    if (recorded !== author.userId && recorded !== null) {
      state.usersByPrincipal = {
        ...state.usersByPrincipal,
        [caller.principalId]: recorded === undefined ? author.userId : null,
      };
    }
  }
  const msgAuthor = payload.message === undefined ? undefined : author;
  const name =
    delivered?.responderName ??
    (msgAuthor && msgAuthor.isBot !== true && !msgAuthor.isMe
      ? msgAuthor.fullName || msgAuthor.userName || undefined
      : undefined);
  if (name !== undefined && state.namesByPrincipal?.[caller.principalId] !== name) {
    state.namesByPrincipal = recordPrincipalName(state.namesByPrincipal, caller.principalId, name);
  }
}

function resolveInputAnswer(
  state: ChatSdkChannelState,
  payload: ChannelDelivery<ChatSdkChannelState>,
): Answer | undefined {
  const answer = (payload.state as Partial<ChatSdkDeliveryState> | undefined)?.inputAnswer;
  if (!answer) return undefined;
  const card = state.pendingInputCards?.[answer.messageId];
  const req = card?.requests.find(
    (c) =>
      card.resolved[c.interactionId] === undefined &&
      c.request.kind !== "sign-in" &&
      c.request.options?.some((o) => o.id === answer.optionId) === true,
  );
  return req ? { optionId: answer.optionId, interactionId: req.interactionId } : undefined;
}

async function fetchAttachment<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  url: string,
): Promise<FetchFileResult | null> {
  const ref = parseChatSdkFileRef(new URL(url));
  if (!ref) return null;
  await bot.initialize();
  const rehydrated = bot.getAdapter(ref.adapter).rehydrateAttachment?.(ref.attachment);
  if (!rehydrated?.fetchData) {
    throw new EveAttachmentError({
      adapterKind: "chat-sdk",
      kind: "resolver-threw",
      message: `the ${ref.adapter} adapter can't download it after the webhook returns.`,
    });
  }
  let data: Buffer | ArrayBuffer;
  try {
    data = await rehydrated.fetchData();
  } catch (cause) {
    throw wrapAttachmentError("chat-sdk", cause, `the ${ref.adapter} download failed.`);
  }
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  assertWithinLimit(bytes, DEFAULT_UPLOAD_POLICY.maxBytes, "chat-sdk");
  return { bytes, mediaType: ref.attachment.mimeType };
}

function threadFromState<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  state: ChatSdkChannelState,
): Thread | null {
  if (!state.thread) return null;
  try {
    const s = state.thread;
    return new ThreadImpl({
      adapter: bot.getAdapter(s.adapterName),
      channelId: s.channelId,
      channelVisibility: s.channelVisibility,
      currentMessage: s.currentMessage ? Message.fromJSON(s.currentMessage) : undefined,
      id: s.id,
      isDM: s.isDM,
      stateAdapter: bot.getState(),
    });
  } catch (error) {
    log.warn("failed to rebuild Chat SDK thread from channel state", { error });
    return null;
  }
}

function serializeThread<TAdapters extends ChatSdkAdapters>(
  bot: Chat<TAdapters>,
  thread: SerializedThread | Thread | string,
  adapterName?: string,
): SerializedThread {
  if (typeof thread !== "string") {
    if ("_type" in thread && thread._type === "chat:Thread") return thread;
    return (thread as Thread).toJSON();
  }
  const sep = thread.indexOf(":");
  const resolved =
    adapterName ??
    (sep > 0
      ? thread.slice(0, sep)
      : (() => {
          throw new Error("chatSdkChannel string thread references require options.adapterName.");
        })());
  const adapter = bot.getAdapter(resolved);
  return {
    _type: "chat:Thread",
    adapterName: resolved,
    channelId: adapter.channelIdFromThreadId(thread),
    channelVisibility: adapter.getChannelVisibility?.(thread),
    id: thread,
    isDM: adapter.isDM?.(thread) ?? false,
  };
}
