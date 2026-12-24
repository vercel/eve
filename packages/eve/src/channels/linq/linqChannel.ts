import type {
  BoundChannelRespondOptions,
  BoundChannelSendOptions,
  BoundChannelSessionOperations,
} from "#channel/channel-operations.js";
import type { ChannelInboundResult } from "#channel/inbound-result.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { sameEnvironmentVercelOidc } from "#channel/auth/same-environment-oidc.js";
import {
  chatSdkChannel,
  type ChatSdkChannelBridge,
  type ChatSdkChannelEvents,
  type ChatSdkChannelState,
  type ChatSdkInstrumentationMetadata,
  type ChatSdkReceiveTarget,
} from "#channels/chat-sdk/index.js";
import { createMemoryState } from "@chat-adapter/state-memory";
import type { Channel } from "#definitions/authoring/channel.js";
import {
  dispatchIMessageTapbacks,
  iMessageTapbackTool,
  type IMessageTapback,
  type IMessageTapbackContext,
  type IMessageTapbackResult,
  type IMessageTapbackToolInput,
} from "#channels/imessage/tapbacks.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { LinqAPIV3 } from "@linqapp/sdk";
import {
  createLinqAdapter,
  type LinqAdapterConfig,
  type LinqCredentialProvider,
  type LinqCredentials,
} from "@linqapp/chat-sdk-adapter";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  Message,
  RawMessage,
  StateAdapter,
  StreamChunk,
  Thread,
} from "chat";
import { formatReplyContext } from "#channels/chat-sdk/reply-context.js";
import {
  linqInboundContent,
  linqQuotedMessage,
  rehydrateLinqAttachment,
} from "#channels/linq/inboundContent.js";

type LinqMessageSendResponse = Awaited<ReturnType<LinqAPIV3["chats"]["messages"]["send"]>>;
type LinqRawMessage =
  | LinqAPIV3.UnwrapWebhookEvent["data"]
  | LinqMessageSendResponse
  | LinqAPIV3.Message;
type LinqThreadId = {
  chatId: string;
  isGroup?: boolean;
  pendingHandle?: string;
};

interface LinqDeliveryStatusEvent {
  readonly status: "sent" | "delivered" | "read" | "failed";
  readonly threadId: string;
  readonly messageId: string;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
  };
  readonly raw: unknown;
}

interface LinqAdapterSendOptions {
  readonly textDecorations?: LinqAPIV3.TextDecoration[];
  readonly idempotencyKey?: string;
}

/** Options for a message send already bound to one Linq conversation. */
export type LinqSendOptions = BoundChannelSendOptions<ChatSdkChannelState>;

/** Options for an input response already bound to one Linq conversation. */
export type LinqRespondOptions = BoundChannelRespondOptions<ChatSdkChannelState>;

/**
 * Operations on the session that owns one Linq conversation, keyed by the same continuation token
 * eve dispatches the message to. `auth` defaults to the message's author.
 */
export interface LinqSessionOperations extends BoundChannelSessionOperations<ChatSdkChannelState> {}

/** Context passed to {@link LinqChannelConfig.onMessage}. */
export interface LinqInboundMessageContext extends LinqSessionOperations {
  /** Returns whether this conversation has an active eve session. */
  isSubscribed(): Promise<boolean>;
  /** Low-level Chat SDK thread for Linq-specific operations. */
  readonly thread: Thread;
}

/** Result of {@link LinqChannelConfig.onMessage}. Return `null` to drop the message. */
export type LinqInboundResult = ChannelInboundResult;

/** The Chat SDK adapter eve builds for Linq. */
export interface LinqAdapter extends Adapter<LinqThreadId, LinqRawMessage> {
  fetchMessage(threadId: string, messageId: string): Promise<Message<LinqRawMessage> | null>;
  postMessage(
    threadId: string,
    message: AdapterPostableMessage,
    options?: LinqAdapterSendOptions,
  ): Promise<RawMessage<LinqRawMessage>>;
  openDM(handle: string): Promise<string>;
  markRead(threadId: string, messageId?: string): Promise<void>;
  stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>,
  ): Promise<RawMessage<LinqRawMessage>>;
  onDeliveryStatus(listener: (event: LinqDeliveryStatusEvent) => void): () => void;
  rehydrateAttachment(attachment: Attachment): Attachment;
  channelIdFromThreadId(threadId: string): string;
  isDM(threadId: string): boolean;
}

/** A direct value or lazy resolver for a Linq credential. */
export type LinqCredentialValue = string | (() => string | Promise<string>);

/**
 * Verifies a webhook forwarded by a trusted provider such as Vercel Connect, given the request
 * and its raw body. Return a falsy value or throw to reject the request.
 */
export type LinqWebhookVerifier = (request: Request, rawBody: Uint8Array) => unknown;

/** Linq credentials for outbound API calls and inbound webhook verification. */
export interface LinqChannelCredentials {
  /** API key for outbound Linq API calls. */
  readonly apiKey?: LinqCredentialValue;
  /** Signing secret for direct Linq webhook delivery. */
  readonly signingSecret?: LinqCredentialValue;
  /** Trusted verifier for webhooks forwarded by a provider such as Vercel Connect. */
  readonly webhookVerifier?: LinqWebhookVerifier;
}

/** Configuration for {@link linqChannel}. */
export interface LinqChannelConfig {
  /**
   * Replaces the Linq adapter. Receives the adapter eve builds from `credentials` and `baseURL`,
   * and returns the adapter the channel uses, such as a wrapper that delegates to it.
   */
  readonly adapter?: (base: LinqAdapter) => LinqAdapter;
  /** Optional Linq API base URL, for example a sandbox endpoint. */
  readonly baseURL?: string;
  /** Outbound credentials and inbound webhook verification. */
  readonly credentials?: LinqChannelCredentials;
  /** Per-event overrides for the underlying Chat SDK channel. */
  readonly events?: ChatSdkChannelEvents<{ linq: LinqAdapter }>;
  /** Inbound message policy. Defaults to dispatching with the Linq message author's user auth. */
  readonly onMessage?: (
    ctx: LinqInboundMessageContext,
    message: Message,
  ) => LinqInboundResult | Promise<LinqInboundResult>;
  /**
   * Inbound tapback policy. Tapbacks are ignored by default. Return a result to
   * send the tapback to the agent as a message such as `Tapback: Loved “See you at 7”`,
   * or `null` to ignore it.
   */
  readonly onTapback?: (
    ctx: IMessageTapbackContext,
    tapback: IMessageTapback,
  ) => IMessageTapbackResult | Promise<IMessageTapbackResult>;
  /** Override the default webhook route (`/eve/v1/linq`). */
  readonly route?: string;
  /**
   * Chat SDK state adapter for thread subscriptions, locks, and duplicate checks. Defaults to
   * in-memory state, which does not survive restarts.
   */
  readonly state?: StateAdapter;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Display name used by the Chat SDK runtime. Defaults to `"eve"`. */
  readonly userName?: string;
}

/** First-class eve channel backed by Linq iMessage and SMS. */
export interface LinqChannel extends Channel<
  ChatSdkChannelState,
  ChatSdkReceiveTarget,
  ChatSdkInstrumentationMetadata
> {
  /**
   * Returns a tool that lets the model react to the latest message in the
   * conversation with a tapback. Export it from a file in `agent/tools/`.
   */
  tapbackTool(): ToolDefinition<IMessageTapbackToolInput, string>;
}

/**
 * Creates an eve channel for Linq-powered iMessage and SMS conversations.
 *
 * @example
 * ```ts
 * import { connectLinqCredentials } from "@vercel/connect/eve";
 * import { linqChannel } from "eve/channels/linq";
 *
 * export default linqChannel({
 *   credentials: connectLinqCredentials("linq/my-agent"),
 * });
 * ```
 */
export function linqChannel(config: LinqChannelConfig): LinqChannel {
  const adapterConfig: LinqAdapterConfig = normalizeCredentials(config.credentials);
  if (config.baseURL !== undefined) adapterConfig.baseURL = config.baseURL;
  const base = createLinqAdapter(adapterConfig);
  const linq = config.adapter?.(base) ?? base;
  linq.rehydrateAttachment = rehydrateLinqAttachment;
  const bridge = chatSdkChannel({
    adapters: { linq },
    concurrency: "concurrent",
    events: config.events,
    routes: { linq: config.route ?? "/eve/v1/linq" },
    state: config.state ?? createMemoryState(),
    streaming: false,
    turnPolicy: config.turnPolicy,
    userName: config.userName ?? "eve",
  });
  const onMessage = config.onMessage ?? defaultOnMessage;

  bridge.bot.onDirectMessage(async (thread: Thread, message: Message) => {
    await dispatchMessage(bridge, onMessage, thread, message);
  });
  bridge.bot.onNewMessage(/[\s\S]*/, async (thread: Thread, message: Message) => {
    await dispatchMessage(bridge, onMessage, thread, message);
  });
  if (config.onTapback) {
    dispatchIMessageTapbacks(
      bridge,
      config.onTapback,
      (raw) => (raw as { event_id?: string }).event_id,
    );
  }

  const channel: LinqChannel = Object.assign(bridge.channel, {
    tapbackTool: () =>
      iMessageTapbackTool({
        adapterName: "linq",
        bot: bridge.bot,
        channel,
        channelLabel: "Linq",
      }),
  });
  return channel;
}

function normalizeCredentials(
  credentials: LinqChannelConfig["credentials"],
): Partial<Pick<LinqAdapterConfig, "credentials" | "webhookVerifier">> {
  const { apiKey, signingSecret, webhookVerifier } = credentials ?? {};
  const config: Partial<Pick<LinqAdapterConfig, "credentials" | "webhookVerifier">> = {};
  if (apiKey !== undefined || signingSecret !== undefined) {
    config.credentials = createCredentialProvider(apiKey, signingSecret);
  }
  const verifier =
    webhookVerifier ?? (signingSecret === undefined ? sameEnvironmentVercelOidc() : undefined);
  if (verifier !== undefined) config.webhookVerifier = rejectFalsyResults(verifier);
  return config;
}

function rejectFalsyResults(verifier: LinqWebhookVerifier): LinqWebhookVerifier {
  return async (request: Request, rawBody: Uint8Array) =>
    (await verifier(request, rawBody)) || false;
}

function createCredentialProvider(
  apiKey: LinqCredentialValue | undefined,
  signingSecret: LinqCredentialValue | undefined,
): LinqCredentialProvider {
  return async () => {
    const credentials: LinqCredentials = {
      apiKey: apiKey !== undefined ? await resolveCredentialValue(apiKey) : "",
    };
    if (signingSecret !== undefined) {
      credentials.signingSecret = await resolveCredentialValue(signingSecret);
    }
    return credentials;
  };
}

async function resolveCredentialValue(value: LinqCredentialValue): Promise<string> {
  return typeof value === "function" ? await value() : value;
}

/** Default Linq auth projection for inbound Chat SDK message authors. */
export function defaultLinqAuth(message: Pick<Message, "author">): SessionAuthContext {
  const attributes: Record<string, string> = {};
  if (message.author.userName !== undefined) attributes.user_name = message.author.userName;
  return {
    attributes,
    authenticator: "linq-message",
    issuer: "linq",
    principalId: `linq:${message.author.userId}`,
    principalType: message.author.isBot ? "service" : "user",
    subject: message.author.userId,
  };
}

async function defaultOnMessage(
  _ctx: LinqInboundMessageContext,
  message: Message,
): Promise<LinqInboundResult> {
  return { auth: defaultLinqAuth(message) };
}

async function dispatchMessage(
  bridge: ChatSdkChannelBridge<{ linq: LinqAdapter }>,
  onMessage: NonNullable<LinqChannelConfig["onMessage"]>,
  thread: Thread,
  message: Message,
): Promise<void> {
  const sessionOperations = bridge.sessionOperations({
    defaultAuth: defaultLinqAuth(message),
    thread,
  });
  const ctx: LinqInboundMessageContext = {
    ...sessionOperations,
    isSubscribed: async () => (await sessionOperations.resolveSession()) !== undefined,
    thread,
  };
  const result = await onMessage(ctx, message);
  if (result === null) return;
  const adapter = bridge.bot.getAdapter("linq");
  const content = linqInboundContent(message);
  const [, quoted] = await Promise.all([
    markReadBestEffort(adapter, thread, message),
    content === undefined ? undefined : linqQuotedMessage(adapter, message),
  ]);
  if (content === undefined) return;
  await bridge.send(content, {
    idempotencyKey: message.id,
    auth: result.auth,
    context: [
      ...(result.context ?? []),
      ...(quoted ? [formatReplyContext(quoted, message.text)] : []),
    ],
    history: result.history,
    thread,
    title: result.title,
    ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
  });
}

async function markReadBestEffort(
  adapter: LinqAdapter,
  thread: Thread,
  message: Message,
): Promise<void> {
  try {
    await adapter.markRead(thread.id, message.id);
  } catch {}
}
