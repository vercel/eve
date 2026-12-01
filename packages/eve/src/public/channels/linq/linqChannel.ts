import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import {
  createLinqAdapter,
  type LinqAdapterConfig,
  type LinqCredentials,
} from "#compiled/@linqapp/chat-sdk-adapter/index.js";
import type { Attachment, Message } from "#compiled/chat/index.js";
import { ResponseTooLargeError } from "#execution/public-destination.js";
import { requestPublicUrl } from "#execution/web-fetch/request.js";
import { overLimit } from "#internal/attachments/limited-read.js";
import {
  fetchMessageBestEffort,
  type MessageLookup,
} from "#public/channels/chat-sdk/fetch-message.js";
import {
  createIMessageChatSdkChannel,
  iMessageAuthorAuth,
  iMessageInboundContent,
  type IMessageInboundContext,
  type IMessageInboundResult,
  type QuotedMessage,
} from "#public/channels/chat-sdk/imessage.js";
import type { ChatSdkChannel, ChatSdkChannelEvents } from "#public/channels/chat-sdk/index.js";
import type {
  IMessageTapback,
  IMessageTapbackContext,
  IMessageTapbackResult,
  IMessageTapbackToolInput,
} from "#public/channels/imessage-tapbacks.js";
import { sameEnvironmentVercelOidc } from "#public/channels/same-environment-oidc.js";
import { asNonEmptyString } from "#public/channels/shared/json.js";
import { DEFAULT_UPLOAD_POLICY } from "#public/channels/upload-policy.js";
import type { ToolDefinition } from "#public/tools/index.js";

/** Context passed to {@link LinqChannelConfig.onMessage}. */
export type LinqInboundMessageContext = IMessageInboundContext;

/** Result of {@link LinqChannelConfig.onMessage}. Return `null` to drop the message. */
export type LinqInboundResult = IMessageInboundResult;

/** A direct value or lazy resolver for a Linq credential. */
export type LinqCredentialValue = string | (() => string | Promise<string>);

/** Verifies a webhook forwarded by a trusted provider such as Vercel Connect. */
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
  /** Optional Linq API base URL, for example a sandbox endpoint. */
  readonly baseURL?: string;
  /** Outbound credentials and inbound webhook verification. */
  readonly credentials?: LinqChannelCredentials;
  /** Per-event overrides for the underlying Chat SDK channel. */
  readonly events?: ChatSdkChannelEvents<{ linq: ReturnType<typeof createLinqAdapter> }>;
  /** Inbound message policy. Defaults to dispatching with the Linq message author's user auth. */
  readonly onMessage?: (
    ctx: LinqInboundMessageContext,
    message: Message,
  ) => LinqInboundResult | Promise<LinqInboundResult>;
  /** Inbound tapback policy. Tapbacks are ignored by default. */
  readonly onTapback?: (
    ctx: IMessageTapbackContext,
    tapback: IMessageTapback,
  ) => IMessageTapbackResult | Promise<IMessageTapbackResult>;
  /** Override the default webhook route (`/eve/v1/linq`). */
  readonly route?: string;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;
  /** Display name used by the Chat SDK runtime. Defaults to `"eve"`. */
  readonly userName?: string;
}

/** First-class eve channel backed by Linq iMessage and SMS. */
export interface LinqChannel extends ChatSdkChannel {
  /** Returns a tool that lets the model react to the latest message with a tapback. */
  tapbackTool(): ToolDefinition<IMessageTapbackToolInput, string>;
}

/** Creates an eve channel for Linq-powered iMessage and SMS conversations. */
export function linqChannel(config: LinqChannelConfig): LinqChannel {
  const { apiKey, signingSecret, webhookVerifier } = config.credentials ?? {};
  const resolve = (v: LinqCredentialValue) => (typeof v === "function" ? v() : v);
  const verifier =
    webhookVerifier ?? (signingSecret === undefined ? sameEnvironmentVercelOidc() : undefined);
  const adapterConfig: LinqAdapterConfig = {
    ...(config.baseURL !== undefined && { baseURL: config.baseURL }),
    ...(apiKey !== undefined && {
      credentials: async (): Promise<LinqCredentials> => ({
        apiKey: await resolve(apiKey),
        ...(signingSecret !== undefined && { signingSecret: await resolve(signingSecret) }),
      }),
    }),
    ...(verifier !== undefined && {
      webhookVerifier: async (req: Request, rawBody: Uint8Array) =>
        (await verifier(req, rawBody)) || false,
    }),
  };
  const linq = createLinqAdapter(adapterConfig);
  linq.rehydrateAttachment = rehydrateLinqAttachment;
  return createIMessageChatSdkChannel({
    adapter: linq,
    adapterName: "linq",
    channelLabel: "Linq",
    defaultAuth: defaultLinqAuth,
    defaultRoute: "/eve/v1/linq",
    events: config.events,
    onMessage: config.onMessage,
    onTapback: config.onTapback,
    route: config.route,
    tapbackId: (raw) => (raw as { event_id?: string }).event_id,
    turnPolicy: config.turnPolicy,
    userName: config.userName,
    prepareInbound: async (adapter, message, markRead) => {
      const content = linqInboundContent(message);
      const [, quoted] = await Promise.all([
        markRead(),
        content === undefined ? undefined : linqQuotedMessage(adapter, message),
      ]);
      return { content, quoted };
    },
  });
}

/** Default Linq auth projection for inbound Chat SDK message authors. */
export function defaultLinqAuth(message: Pick<Message, "author">): SessionAuthContext {
  return iMessageAuthorAuth("linq", "linq-message", message);
}

export const linqInboundContent = iMessageInboundContent;

export async function linqQuotedMessage(
  adapter: MessageLookup,
  message: Message,
): Promise<QuotedMessage | undefined> {
  const id = asNonEmptyString(
    (message.raw as { readonly reply_to?: { readonly message_id?: unknown } | null })?.reply_to
      ?.message_id,
  );
  if (!id) return undefined;
  const target = await fetchMessageBestEffort(adapter, message.threadId, id);
  return target === null ? { id } : { fromAgent: target.author.isMe, id, text: target.text };
}

export function rehydrateLinqAttachment(attachment: Attachment): Attachment {
  const { url } = attachment;
  if (!url) return attachment;
  return {
    ...attachment,
    async fetchData() {
      try {
        const response = await requestPublicUrl(url, {
          headers: {},
          maxResponseSize: DEFAULT_UPLOAD_POLICY.maxBytes,
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error(`Linq CDN returned HTTP ${response.status}.`);
        return Buffer.from(await response.arrayBuffer());
      } catch (error) {
        if (error instanceof ResponseTooLargeError) {
          throw overLimit(DEFAULT_UPLOAD_POLICY.maxBytes, "linq");
        }
        throw error;
      }
    },
  };
}
