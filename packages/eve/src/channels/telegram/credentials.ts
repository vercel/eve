import type { TelegramBotToken } from "#channels/telegram/api.js";
import type { TelegramWebhookSecretToken } from "#channels/telegram/verify.js";
import type { TelegramWebhookVerifier } from "#channels/telegram/verify.js";

/** Credentials for the Telegram channel and its API. */
export interface TelegramChannelCredentials {
  readonly botToken?: TelegramBotToken;
  readonly webhookSecretToken?: TelegramWebhookSecretToken;
  readonly webhookVerifier?: TelegramWebhookVerifier;
}
