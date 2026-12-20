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
import type { ToolDefinition } from "eve/tools";
import {
  chatSdkChannel,
  type ChatSdkChannel,
  type ChatSdkChannelBridge,
  type ChatSdkChannelEvents,
} from "eve/channels/chat-sdk";
import type { ChannelInboundResult, SessionAuthContext, TurnPolicy } from "eve/internal/channels";
import {
  dispatchIMessageTapbacks,
  formatReplyContext,
  IMESSAGE_TAPBACKS,
  iMessageTapbackTool,
  sameEnvironmentVercelOidc,
  type IMessageTapback,
  type IMessageTapbackContext,
  type IMessageTapbackResult,
  type IMessageTapbackToolInput,
  type IMessageTapbackType,
} from "eve/internal/channels/imessage";

import { addPhotonAttachmentDownloads, addPhotonAttachmentRehydration } from "./attachments.js";
import { photonInboundContent, photonQuotedMessage } from "./inboundContent.js";

export {
  IMESSAGE_TAPBACKS,
  type IMessageTapback,
  type IMessageTapbackContext,
  type IMessageTapbackResult,
  type IMessageTapbackToolInput,
  type IMessageTapbackType,
};

interface PhotonThreadId {
  chatGuid: string;
  phone?: string;
}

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
 * replace the body eve parses.
 */
export type PhotonIMessageWebhookVerifier = (request: Request, rawBody: string) => unknown;

/** Context passed to {@link PhotonIMessageChannelConfig.onMessage}. */
export interface PhotonInboundMessageContext {
  /** Low-level Chat SDK thread for iMessage-specific operations. */
  readonly thread: Thread;
}

/** Result of {@link PhotonIMessageChannelConfig.onMessage}. Return `null` to drop the message. */
export type PhotonInboundResult = ChannelInboundResult;

/** Configuration for {@link photonIMessageChannel}. */
export interface PhotonIMessageChannelConfig {
  /** Replaces or wraps the base Photon iMessage adapter. */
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
  /** Inbound tapback policy. Tapbacks are ignored by default. */
  readonly onTapback?: (
    ctx: IMessageTapbackContext,
    tapback: IMessageTapback,
  ) => IMessageTapbackResult | Promise<IMessageTapbackResult>;
  /** Override the default webhook route (`/eve/v1/photon`). */
  readonly route?: string;
  /** Chat SDK state adapter. Defaults to in-memory state. */
  readonly state?: StateAdapter;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Display name used by the Chat SDK runtime. Defaults to `"eve"`. */
  readonly userName?: string;
  /** Photon webhook signing secret. Falls back to `IMESSAGE_WEBHOOK_SECRET`. */
  readonly webhookSecret?: string;
  /** Trusted webhook verifier. Takes precedence over `webhookSecret`. Defaults to Vercel OIDC. */
  readonly webhookVerifier?: PhotonIMessageWebhookVerifier;
}

/** First-class eve channel backed by Photon iMessage. */
export interface PhotonIMessageChannel extends ChatSdkChannel {
  /** Returns a tool that lets the model react to the latest message with a tapback. */
  tapbackTool(): ToolDefinition<IMessageTapbackToolInput, string>;
}

/**
 * Constructs a synchronous Photon iMessage Chat SDK adapter directly from
 * `@photon-ai/chat-adapter-imessage`, defaulting to same-environment Vercel OIDC
 * verification when neither `webhookVerifier` nor `webhookSecret` is provided.
 */
export function createPhotonIMessageAdapter(config: {
  readonly credentials: PhotonIMessageChannelCredentials;
  readonly webhookSecret?: string;
  readonly webhookVerifier?: PhotonIMessageWebhookVerifier;
}): PhotonIMessageAdapter {
  const webhookSecret = config.webhookSecret ?? process.env.IMESSAGE_WEBHOOK_SECRET;
  return createiMessageAdapter({
    credentials: config.credentials,
    ...(config.webhookVerifier
      ? { webhookVerifier: config.webhookVerifier }
      : webhookSecret
        ? { webhookSecret }
        : { webhookVerifier: sameEnvironmentVercelOidc() }),
  });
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
  addPhotonAttachmentRehydration(imessage);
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
  if (config.onTapback) {
    dispatchIMessageTapbacks(bridge, config.onTapback, (raw) => (raw as { id?: string }).id);
  }

  const channel: PhotonIMessageChannel = Object.assign(bridge.channel, {
    tapbackTool: () =>
      iMessageTapbackTool({
        adapterName: "imessage",
        bot: bridge.bot,
        channel,
        channelLabel: "Photon iMessage",
        sendEmoji: sendPhotonEmojiTapback,
      }),
  });
  return channel;
}

async function sendPhotonEmojiTapback(
  adapter: Adapter,
  threadId: string,
  messageId: string,
  emoji: string,
): Promise<void> {
  const message = await adapter.fetchMessage?.(threadId, messageId);
  const target = message?.raw as { react?: (emoji: string) => Promise<unknown> } | undefined;
  if (typeof target?.react !== "function") {
    throw new Error("Photon could not find the message to react to.");
  }
  await target.react(emoji);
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
  await addPhotonAttachmentDownloads(message, adapter);
  const content = photonInboundContent(message);
  if (content === undefined) return;
  const quoted = photonQuotedMessage(message);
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
