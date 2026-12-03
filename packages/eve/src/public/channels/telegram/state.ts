import type { ChannelResolveSession } from "#channel/channel-operations.js";
import { telegramContinuationToken } from "#public/channels/telegram/api.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramMessageReference,
  TelegramUser,
} from "#public/channels/telegram/inbound.js";
import type { TelegramChannelState } from "#public/channels/telegram/telegramChannel.js";
import { isObject } from "#shared/guards.js";

export function stateFromTelegramMessage(
  message: TelegramMessage,
  botUsername: string | undefined,
): TelegramChannelState {
  return {
    ...initialTelegramState(botUsername),
    chatId: message.chat.id,
    chatType: message.chat.type,
    messageThreadId: sessionThreadId(message, message.raw),
    replyToBotMessageId:
      message.replyToMessage?.from?.isBot === true ? message.replyToMessage.messageId : null,
    triggeringUserId: message.from?.id ?? null,
    triggeringUserName:
      message.from === undefined ? null : (telegramUserName(message.from) ?? null),
  };
}

export function telegramUserName(user: TelegramUser): string | undefined {
  const name = [user.firstName, user.lastName].filter((part) => part !== undefined && part !== "");
  if (name.length > 0) return name.join(" ");
  return user.username === undefined ? undefined : `@${user.username}`;
}

export function stateFromTelegramCallbackQuery(
  query: TelegramCallbackQuery,
  botUsername: string | undefined,
): TelegramChannelState {
  const message = query.message;
  if (!message) {
    return { ...initialTelegramState(botUsername), triggeringUserId: query.from.id };
  }
  return {
    ...initialTelegramState(botUsername),
    chatId: message.chat.id,
    chatType: message.chat.type,
    messageThreadId: sessionThreadId(message, query.raw.message),
    triggeringUserId: query.from.id,
  };
}

export function telegramContinuationTokenFromState(state: TelegramChannelState): string {
  return telegramContinuationToken({
    chatId: state.chatId ?? "",
    conversationId: state.conversationId ?? undefined,
    messageThreadId: state.messageThreadId ?? undefined,
  });
}

export function telegramPostedMessageToken(chatId: string, messageId: string): string {
  return `message:${chatId}:${messageId}`;
}

export async function resolveTelegramContinuationToken(
  state: TelegramChannelState,
  messageId: string | null | undefined,
  resolveSession: ChannelResolveSession,
): Promise<string> {
  if (state.chatId && messageId) {
    const alias = telegramPostedMessageToken(state.chatId, messageId);
    if ((await resolveSession(alias)) !== undefined) return alias;
  }
  return telegramContinuationTokenFromState(state);
}

export function initialTelegramState(botUsername: string | undefined): TelegramChannelState {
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

function sessionThreadId(message: TelegramMessageReference, raw: unknown): number | null {
  return message.chat.type === "private" || (isObject(raw) && raw.is_topic_message === true)
    ? (message.messageThreadId ?? null)
    : null;
}
