import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { Adapter, Attachment, Message } from "#compiled/chat/index.js";
import {
  createiMessageAdapter,
  type iMessageAdapter,
} from "#compiled/@photon-ai/chat-adapter-imessage/index.js";
import type { ChatSdkChannel, ChatSdkChannelEvents } from "#public/channels/chat-sdk/index.js";
import {
  createIMessageChatSdkChannel,
  iMessageAuthorAuth,
  iMessageInboundContent,
  type IMessageInboundContext,
  type IMessageInboundResult,
  type QuotedMessage,
} from "#public/channels/chat-sdk/imessage.js";
import type {
  IMessageTapback,
  IMessageTapbackContext,
  IMessageTapbackResult,
  IMessageTapbackToolInput,
} from "#public/channels/imessage-tapbacks.js";
import { sameEnvironmentVercelOidc } from "#public/channels/same-environment-oidc.js";
import { asNonEmptyString, asRecord, asString } from "#public/channels/shared/json.js";
import type { ToolDefinition } from "#public/tools/index.js";

/** Lazily resolves the Photon project credentials used by {@link photonIMessageChannel}. */
export type PhotonIMessageChannelCredentials = () =>
  | PhotonProjectCredentials
  | Promise<PhotonProjectCredentials>;

/** A Photon project's ID and secret. */
export interface PhotonProjectCredentials {
  readonly projectId: string;
  readonly projectSecret: string;
}

/** Verifies a webhook forwarded by a trusted provider such as Vercel Connect. */
export type PhotonIMessageWebhookVerifier = (request: Request, rawBody: string) => unknown;

/** Context passed to {@link PhotonIMessageChannelConfig.onMessage}. */
export type PhotonInboundMessageContext = IMessageInboundContext;

/** Result of {@link PhotonIMessageChannelConfig.onMessage}. Return `null` to drop the message. */
export type PhotonInboundResult = IMessageInboundResult;

/** Configuration for {@link photonIMessageChannel}. */
export interface PhotonIMessageChannelConfig {
  /** Lazy Photon project credentials, such as `connectPhotonCredentials(...)`. */
  readonly credentials: PhotonIMessageChannelCredentials;
  /** Per-event overrides for the underlying Chat SDK channel. */
  readonly events?: ChatSdkChannelEvents<{ imessage: iMessageAdapter }>;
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
export interface PhotonIMessageChannel extends ChatSdkChannel {
  /** Returns a tool that lets the model react to the latest message with a tapback. */
  tapbackTool(): ToolDefinition<IMessageTapbackToolInput, string>;
}

/** Creates an eve channel for Photon-powered iMessage. */
export function photonIMessageChannel(config: PhotonIMessageChannelConfig): PhotonIMessageChannel {
  const webhookSecret = config.webhookSecret ?? process.env.IMESSAGE_WEBHOOK_SECRET;
  const imessage = createiMessageAdapter({
    credentials: config.credentials,
    ...(config.webhookVerifier
      ? { webhookVerifier: config.webhookVerifier }
      : webhookSecret
        ? { webhookSecret }
        : { webhookVerifier: sameEnvironmentVercelOidc() }),
  });
  addPhotonAttachmentRehydration(imessage);
  return createIMessageChatSdkChannel({
    adapter: imessage,
    adapterName: "imessage",
    channelLabel: "Photon iMessage",
    defaultAuth: defaultPhotonAuth,
    defaultRoute: "/eve/v1/photon",
    events: config.events,
    onMessage: config.onMessage,
    onTapback: config.onTapback,
    route: config.route,
    tapbackId: (raw) => (raw as { id?: string }).id,
    turnPolicy: config.turnPolicy,
    userName: config.userName,
    sendEmoji: async (adapter: Adapter, threadId: string, messageId: string, emoji: string) => {
      const target = (await adapter.fetchMessage?.(threadId, messageId))?.raw as
        | { react?: (e: string) => Promise<unknown> }
        | undefined;
      if (typeof target?.react !== "function") {
        throw new Error("Photon could not find the message to react to.");
      }
      await target.react(emoji);
    },
    prepareInbound: async (adapter, message, markRead) => {
      await markRead();
      await addPhotonAttachmentDownloads(message, adapter);
      const content = photonInboundContent(message);
      return { content, quoted: content === undefined ? undefined : photonQuotedMessage(message) };
    },
  });
}

/** Default Photon auth projection for inbound Chat SDK message authors. */
export function defaultPhotonAuth(message: Pick<Message, "author">): SessionAuthContext {
  return iMessageAuthorAuth("photon", "photon-imessage", message);
}

export const photonInboundContent = iMessageInboundContent;

interface SpectrumContent {
  readonly content?: SpectrumContent;
  readonly id?: unknown;
  readonly items?: readonly { readonly content?: SpectrumContent }[];
  readonly text?: unknown;
  readonly type?: unknown;
  readonly target?: {
    readonly content?: SpectrumContent;
    readonly contentPreview?: unknown;
    readonly direction?: unknown;
    readonly id?: unknown;
  };
}

interface PhotonAdapter {
  readonly app: unknown;
  fetchMessage(threadId: string, messageId: string): Promise<Message | null>;
  rehydrateAttachment?(attachment: Attachment): Attachment;
}

export function photonQuotedMessage(message: Message): QuotedMessage | undefined {
  const content = (message.raw as { readonly content?: SpectrumContent } | null)?.content;
  if (content?.type !== "reply") return undefined;
  const target = content.target;
  const id = asNonEmptyString(target?.id);
  if (!id) return undefined;
  const text = asString(target?.contentPreview) ?? spectrumText(target?.content);
  const fromAgent =
    target?.direction === "outbound" ? true : target?.direction === "inbound" ? false : undefined;
  return { id, ...(text !== undefined && { text }), ...(fromAgent !== undefined && { fromAgent }) };
}

function spectrumText(c: SpectrumContent | undefined): string | undefined {
  if (c?.type === "text") return asString(c.text);
  if (c?.type === "reply") return spectrumText(c.content);
  if (c?.type !== "group" || !Array.isArray(c.items)) return undefined;
  const texts = c.items.map((i) => spectrumText(i?.content)).filter((t): t is string => Boolean(t));
  return texts.length > 0 ? texts.join("\n") : undefined;
}

export async function addPhotonAttachmentDownloads(
  message: Message,
  adapter: PhotonAdapter,
): Promise<void> {
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) return;
  const raw = message.raw as { readonly content?: SpectrumContent; readonly space?: unknown };
  const ids = contentAttachmentIds(raw.content);
  if (attachments.some((_, i) => ids[i] === undefined)) {
    try {
      const refetched = await adapter.fetchMessage(message.threadId, message.id);
      const refIds = contentAttachmentIds(
        (refetched?.raw as { readonly content?: SpectrumContent } | undefined)?.content,
      );
      attachments.forEach((_, i) => {
        ids[i] ??= refIds[i];
      });
    } catch {}
  }
  const phone = asString(asRecord(raw.space)?.phone);
  attachments.forEach((a, i) => {
    const id = ids[i];
    if (a.fetchData !== undefined || id === undefined) return;
    a.fetchMetadata = phone === undefined ? { id } : { id, phone };
    a.fetchData = () => downloadAttachment(adapter.app, id, phone);
  });
}

export function addPhotonAttachmentRehydration(adapter: PhotonAdapter): void {
  adapter.rehydrateAttachment = (a) => {
    const { id, phone } = a.fetchMetadata ?? {};
    return id === undefined
      ? a
      : { ...a, fetchData: () => downloadAttachment(adapter.app, id, phone) };
  };
}

interface SpectrumRuntime {
  client: unknown;
  config: unknown;
  store: unknown;
  definition: {
    actions?: {
      getAttachment?: (
        ctx: { client: unknown; config: unknown; store: unknown },
        id: string,
        phone?: string,
      ) => Promise<{ read(): Promise<Buffer> } | undefined>;
    };
  };
}

async function downloadAttachment(app: unknown, id: string, phone?: string): Promise<Buffer> {
  const runtime = (
    app as { __internal?: { platforms: ReadonlyMap<string, SpectrumRuntime> } } | null
  )?.__internal?.platforms.get("iMessage");
  const getAttachment = runtime?.definition.actions?.getAttachment;
  if (!runtime || !getAttachment) {
    throw new Error("The iMessage adapter has no Spectrum app to download attachments with.");
  }
  const found = await getAttachment(
    { client: runtime.client, config: runtime.config, store: runtime.store },
    id,
    phone,
  );
  if (!found) throw new Error(`iMessage attachment ${id} was not found.`);
  return found.read();
}

function contentAttachmentIds(c: SpectrumContent | undefined): (string | undefined)[] {
  if (!c) return [];
  if (c.type === "attachment" || c.type === "voice") return [asNonEmptyString(c.id)];
  if (c.type === "reply") return contentAttachmentIds(c.content);
  return c.type === "group" ? (c.items ?? []).flatMap((i) => contentAttachmentIds(i.content)) : [];
}
