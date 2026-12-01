/** Per-session instrumentation snapshot for Telegram runtime telemetry. */
export interface TelegramInstrumentationMetadata extends Record<string, unknown> {
  readonly chatId: string | null;
  readonly chatType: import("#public/channels/telegram/inbound.js").TelegramChatType | null;
  readonly triggeringUserId: string | null;
}

export {
  defaultTelegramAuth,
  telegramChannel,
  type TelegramChannel,
  type TelegramChannelConfig,
  type TelegramChannelContext,
  type TelegramChannelCredentials,
  type TelegramChannelEvents,
  type TelegramChannelState,
  type TelegramContext,
  type TelegramEventContext,
  type TelegramHandle,
  type TelegramInboundResult,
  type TelegramReceiveTarget,
} from "#public/channels/telegram/telegramChannel.js";

export {
  telegramContinuationToken,
  type TelegramApiOptions,
  type TelegramApiResponse,
  type TelegramBotToken,
  type TelegramEphemeralMessageParameters,
  type TelegramFetch,
  type TelegramMessageBody,
  type TelegramMessageResult,
} from "#public/channels/telegram/api.js";

export {
  type TelegramAttachment,
  type TelegramCallbackQuery,
  type TelegramChat,
  type TelegramChatType,
  type TelegramInboundContext,
  type TelegramMessage,
  type TelegramMessageReference,
  type TelegramUpdate,
  type TelegramUser,
} from "#public/channels/telegram/inbound.js";

export { type TelegramInteractionMessage } from "#public/channels/telegram/hitl.js";

export {
  type TelegramWebhookSecretToken,
  type TelegramWebhookVerifier,
} from "#public/channels/telegram/verify.js";
