import { createMemoryState } from "#compiled/@chat-adapter/state-memory/index.js";
import type { Adapter, Message, Thread } from "#compiled/chat/index.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import {
  chatSdkChannel,
  messageContentOf,
  type ChatSdkChannel,
  type ChatSdkChannelEvents,
} from "#public/channels/chat-sdk/index.js";
import {
  dispatchIMessageTapbacks,
  iMessageTapbackTool,
  type IMessageTapback,
  type IMessageTapbackContext,
  type IMessageTapbackResult,
  type IMessageTapbackToolInput,
} from "#public/channels/imessage-tapbacks.js";
import type { ToolDefinition } from "#public/tools/index.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export interface QuotedMessage {
  readonly id: string;
  readonly text?: string;
  readonly fromAgent?: boolean;
}
export interface IMessageInboundContext {
  readonly thread: Thread;
}
export type IMessageInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly history?: readonly SessionHistoryMessage[];
  readonly title?: string;
  readonly turnPolicy?: TurnPolicy;
} | null;

const neutralize = (s: string) => s.replace(/<(\/?)(reply_context|quoted_message)/giu, "&lt;$1$2");
const clamp = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

export function formatReplyContext(quoted: QuotedMessage, reply: string): string {
  const target = quoted.fromAgent === true ? "one of your earlier messages" : "an earlier message";
  const text = quoted.text === undefined ? undefined : neutralize(quoted.text.trim());
  const replyText = neutralize(reply.trim());
  const subject = replyText
    ? `The person's message ${JSON.stringify(clamp(replyText, 200))}`
    : "The person's next message";
  return [
    "<reply_context>",
    `${subject} is a reply to ${target} (message_id: ${quoted.id}).`,
    ...(text
      ? ["<quoted_message>", clamp(text, 1000), "</quoted_message>"]
      : ["The replied-to message's text is not available."]),
    "</reply_context>",
  ].join("\n");
}

export function iMessageAuthorAuth(
  issuer: string,
  authenticator: string,
  message: Pick<Message, "author">,
): SessionAuthContext {
  return {
    attributes: message.author.userName !== undefined ? { user_name: message.author.userName } : {},
    authenticator,
    issuer,
    principalId: `${issuer}:${message.author.userId}`,
    principalType: message.author.isBot ? "service" : "user",
    subject: message.author.userId,
  };
}

export function iMessageInboundContent(message: Message): MessageContent | undefined {
  const content = messageContentOf(message);
  return typeof content === "string"
    ? content.trim().length > 0
      ? content
      : undefined
    : content.length > 0
      ? content
      : undefined;
}

export function createIMessageChatSdkChannel<
  TName extends string,
  TAdapter extends Adapter & { markRead(threadId: string, messageId: string): Promise<void> },
>(spec: {
  readonly adapter: TAdapter;
  readonly adapterName: TName;
  readonly channelLabel: string;
  readonly defaultAuth: (message: Pick<Message, "author">) => SessionAuthContext;
  readonly defaultRoute: string;
  readonly events?: ChatSdkChannelEvents<Record<TName, TAdapter>>;
  readonly onMessage?: (
    ctx: IMessageInboundContext,
    message: Message,
  ) => IMessageInboundResult | Promise<IMessageInboundResult>;
  readonly onTapback?: (
    ctx: IMessageTapbackContext,
    tapback: IMessageTapback,
  ) => IMessageTapbackResult | Promise<IMessageTapbackResult>;
  readonly prepareInbound: (
    adapter: TAdapter,
    message: Message,
    markRead: () => Promise<void>,
  ) => Promise<{ readonly content: MessageContent | undefined; readonly quoted?: QuotedMessage }>;
  readonly route?: string;
  readonly sendEmoji?: (
    adapter: Adapter,
    threadId: string,
    messageId: string,
    emoji: string,
  ) => Promise<void>;
  readonly tapbackId: (raw: unknown) => string | undefined;
  readonly turnPolicy?: TurnPolicy;
  readonly userName?: string;
}): ChatSdkChannel & { tapbackTool(): ToolDefinition<IMessageTapbackToolInput, string> } {
  const bridge = chatSdkChannel({
    adapters: { [spec.adapterName]: spec.adapter } as Record<TName, TAdapter>,
    concurrency: "concurrent",
    events: spec.events,
    routes: { [spec.adapterName]: spec.route ?? spec.defaultRoute } as Partial<
      Record<TName, string>
    >,
    state: createMemoryState(),
    streaming: false,
    turnPolicy: spec.turnPolicy,
    userName: spec.userName ?? "eve",
  });
  const onMessage: (
    ctx: IMessageInboundContext,
    message: Message,
  ) => IMessageInboundResult | Promise<IMessageInboundResult> =
    spec.onMessage ?? (async (_ctx, msg) => ({ auth: spec.defaultAuth(msg) }));
  const handle = async (thread: Thread, message: Message) => {
    const result = await onMessage({ thread }, message);
    if (result === null) return;
    const adapter = bridge.bot.getAdapter(spec.adapterName);
    const markRead = async () => {
      try {
        await adapter.markRead(thread.id, message.id);
      } catch {}
    };
    const { content, quoted } = await spec.prepareInbound(adapter, message, markRead);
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
  };
  bridge.bot.onDirectMessage(handle);
  bridge.bot.onNewMessage(/[\s\S]*/, handle);
  if (spec.onTapback) dispatchIMessageTapbacks(bridge, spec.onTapback, spec.tapbackId);
  const channel = Object.assign(bridge.channel, {
    tapbackTool: () =>
      iMessageTapbackTool({
        adapterName: spec.adapterName,
        bot: bridge.bot,
        channel,
        channelLabel: spec.channelLabel,
        ...(spec.sendEmoji && { sendEmoji: spec.sendEmoji }),
      }),
  });
  return channel;
}
