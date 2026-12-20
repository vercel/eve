import { createMemoryState } from "@chat-adapter/state-memory";
import { createiMessageAdapter } from "@photon-ai/chat-adapter-imessage";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  FileUpload,
  Message,
  ModalElement,
  RawMessage,
  StateAdapter,
  Thread,
  WebhookOptions,
} from "chat";
import type { TurnPolicy } from "eve/channels";
import {
  chatSdkChannel,
  messageContentOf,
  type ChatSdkChannel,
  type ChatSdkChannelBridge,
  type ChatSdkChannelEvents,
  type ChatSdkSendOptions,
} from "eve/channels/chat-sdk";
import type { SessionAuthContext } from "eve/context";

/** Thread identifier used by Photon iMessage adapters. */
export interface PhotonThreadId {
  chatGuid: string;
  phone?: string;
}

/** A Photon project's ID and secret. */
export interface PhotonProjectCredentials {
  readonly projectId: string;
  readonly projectSecret: string;
}

/** Lazily resolves the Photon project credentials used by {@link photonIMessageChannel}. */
export type PhotonIMessageChannelCredentials = () =>
  | PhotonProjectCredentials
  | Promise<PhotonProjectCredentials>;

/**
 * Verifies a webhook forwarded by a trusted provider such as Vercel Connect, given the request
 * and its raw body. Return a falsy value or throw to reject the request; return a string to
 * replace the body parsed by the adapter.
 */
export type PhotonIMessageWebhookVerifier = (request: Request, rawBody: string) => unknown;

/** The Chat SDK adapter built for Photon iMessage. */
export interface PhotonIMessageAdapter extends Adapter<PhotonThreadId, unknown> {
  readonly serverUrl?: string;
  readonly apiKey?: string;
  readonly projectId?: string;
  readonly projectSecret?: string;
  readonly phone?: string;
  readonly webhookSecret?: string;
  app: unknown;
  fetchMessage(threadId: string, messageId: string): Promise<Message | null>;
  openDM(userId: string): Promise<string>;
  markRead(threadId: string, messageId: string): Promise<void>;
  sendEffect(
    threadId: string,
    message: AdapterPostableMessage,
    effect: string,
  ): Promise<RawMessage>;
  sendMiniApp(threadId: string, cardOrUrl: unknown): Promise<RawMessage>;
  sendVoice(
    threadId: string,
    input: Uint8Array | ArrayBuffer | Blob | FileUpload | URL | string,
    options?: { duration?: number; mimeType?: string; name?: string },
  ): Promise<RawMessage>;
  setBackground(
    threadId: string,
    input: "clear" | Uint8Array | ArrayBuffer | Blob | FileUpload | URL | string,
    options?: { mimeType?: string; name?: string },
  ): Promise<void>;
  openModal(
    triggerId: string,
    modal: ModalElement,
    contextId?: string,
  ): Promise<{ viewId: string }>;
  channelIdFromThreadId(threadId: string): string;
  isDM(threadId: string): boolean;
  startGatewayListener(
    options: WebhookOptions,
    durationMs?: number,
    abortSignal?: AbortSignal,
  ): Promise<Response>;
  rehydrateAttachment?: (attachment: Attachment) => Attachment;
}

/** Context passed to {@link PhotonIMessageChannelConfig.onMessage}. */
export interface PhotonInboundMessageContext {
  /** Low-level Chat SDK thread for iMessage-specific operations. */
  readonly thread: Thread;
}

/** Result of {@link PhotonIMessageChannelConfig.onMessage}. Return `null` to drop the message. */
export type PhotonInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly history?: ChatSdkSendOptions["history"];
  /** Overrides the workflow run title without changing the message sent to the model. */
  readonly title?: string;
  /** How this one message treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  readonly turnPolicy?: TurnPolicy;
} | null;

/** Configuration for {@link photonIMessageChannel}. */
export interface PhotonIMessageChannelConfig {
  /** Hook to wrap or customize the underlying Photon Chat SDK adapter. */
  readonly adapter?: (base: PhotonIMessageAdapter) => PhotonIMessageAdapter;
  /** Lazy Photon project credentials, such as `connectPhotonCredentials(...)`. */
  readonly credentials: PhotonIMessageChannelCredentials;
  /** Per-event overrides for the underlying Chat SDK channel. */
  readonly events?: ChatSdkChannelEvents<{ imessage: PhotonIMessageAdapter }>;
  /** Inbound message policy. Defaults to dispatching with the Photon message author's user auth. */
  readonly onMessage?: (
    ctx: PhotonInboundMessageContext,
    message: Message,
  ) => PhotonInboundResult | Promise<PhotonInboundResult>;
  /** Override the default webhook route (`/eve/v1/photon`). */
  readonly route?: string;
  /**
   * Chat SDK state adapter for thread subscriptions, locks, and duplicate checks.
   * Defaults to in-memory state.
   */
  readonly state?: StateAdapter;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Display name used by the Chat SDK runtime. Defaults to `"eve"`. */
  readonly userName?: string;
  /** Photon webhook signing secret. Falls back to `IMESSAGE_WEBHOOK_SECRET`. */
  readonly webhookSecret?: string;
  /** Trusted webhook verifier. Takes precedence over `webhookSecret`. */
  readonly webhookVerifier?: PhotonIMessageWebhookVerifier;
}

/** First-class eve channel backed by Photon iMessage. */
export type PhotonIMessageChannel = ChatSdkChannel;

/**
 * Constructs a synchronous Photon iMessage Chat SDK adapter directly from
 * `@photon-ai/chat-adapter-imessage`.
 */
export function createPhotonIMessageAdapter(config: {
  readonly credentials: PhotonIMessageChannelCredentials;
  readonly webhookSecret?: string;
  readonly webhookVerifier?: PhotonIMessageWebhookVerifier;
}): PhotonIMessageAdapter {
  const webhookSecret = config.webhookSecret ?? process.env.IMESSAGE_WEBHOOK_SECRET;
  const options: NonNullable<Parameters<typeof createiMessageAdapter>[0]> = {
    credentials: config.credentials,
  };
  if (config.webhookVerifier !== undefined) {
    options.webhookVerifier = config.webhookVerifier;
  } else if (webhookSecret !== undefined) {
    options.webhookSecret = webhookSecret;
  }
  return createiMessageAdapter(options);
}

/** Default Photon auth projection for inbound Chat SDK message authors. */
export function defaultPhotonAuth(message: Pick<Message, "author">): SessionAuthContext {
  const attributes: Record<string, string> = {};
  if (message.author.userName !== undefined) attributes.user_name = message.author.userName;
  return {
    attributes,
    authenticator: "photon-imessage",
    issuer: "photon",
    principalId: `photon:${message.author.userId}`,
    principalType: message.author.isBot ? "service" : "user",
    subject: message.author.userId,
  };
}

/**
 * Creates an eve channel backed by Photon iMessage via `@photon-ai/chat-adapter-imessage`.
 */
export function photonIMessageChannel(config: PhotonIMessageChannelConfig): PhotonIMessageChannel {
  const base = createPhotonIMessageAdapter({
    credentials: config.credentials,
    webhookSecret: config.webhookSecret,
    webhookVerifier: config.webhookVerifier,
  });
  const imessage = config.adapter?.(base) ?? base;
  const bridge = chatSdkChannel({
    adapters: { imessage },
    concurrency: "concurrent",
    events: config.events,
    routes: { imessage: config.route ?? "/eve/v1/photon" },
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

  return bridge.channel;
}

async function defaultOnMessage(
  _ctx: PhotonInboundMessageContext,
  message: Message,
): Promise<PhotonInboundResult> {
  return { auth: defaultPhotonAuth(message) };
}

async function dispatchMessage(
  bridge: ChatSdkChannelBridge<{ imessage: PhotonIMessageAdapter }>,
  onMessage: NonNullable<PhotonIMessageChannelConfig["onMessage"]>,
  thread: Thread,
  message: Message,
): Promise<void> {
  const result = await onMessage({ thread }, message);
  if (result === null) return;
  const adapter = bridge.bot.getAdapter("imessage");
  try {
    await adapter.markRead(thread.id, message.id);
  } catch {}
  const content = messageContentOf(message);
  if (typeof content === "string" ? content.trim().length === 0 : content.length === 0) {
    return;
  }
  const sendOptions: ChatSdkSendOptions =
    result.turnPolicy === undefined
      ? {
          auth: result.auth,
          context: result.context ? [...result.context] : undefined,
          history: result.history,
          idempotencyKey: message.id,
          thread,
          title: result.title,
        }
      : {
          auth: result.auth,
          context: result.context ? [...result.context] : undefined,
          history: result.history,
          idempotencyKey: message.id,
          thread,
          title: result.title,
          turnPolicy: result.turnPolicy,
        };
  await bridge.send(content, sendOptions);
}
