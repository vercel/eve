import {
  constantTimeCompare,
  resolveSecret,
  verifyWebhookRequest,
  type SecretProvider,
  type WebhookVerifier,
} from "#public/channels/shared/verify.js";

/** Secret token you set on Telegram's `setWebhook` call. */
export type TelegramWebhookSecretToken = SecretProvider;

/**
 * Caller-supplied inbound webhook verifier. Use it instead of
 * Telegram's secret-token header when an integration authenticates
 * forwarded webhooks before they reach eve.
 *
 * The return value selects how the channel handles the request: return a
 * falsy value to reject the request, a string to accept it and use that
 * string as the verified body, or any other truthy value to accept it and
 * keep the original body.
 */
export type TelegramWebhookVerifier = WebhookVerifier;

export interface TelegramVerifyOptions {
  readonly secretToken: TelegramWebhookSecretToken | undefined;
  readonly webhookVerifier?: TelegramWebhookVerifier;
}

export async function resolveTelegramWebhookSecretToken(
  secretToken?: TelegramWebhookSecretToken,
): Promise<string> {
  return resolveSecret(secretToken, "TELEGRAM_WEBHOOK_SECRET_TOKEN");
}

export async function verifyTelegramRequest(
  request: Request,
  options: TelegramVerifyOptions,
): Promise<string> {
  return verifyWebhookRequest(request, {
    channelName: "telegramChannel",
    webhookVerifier: options.webhookVerifier,
    async verifyNative(req) {
      const secretToken = await resolveTelegramWebhookSecretToken(options.secretToken);
      const header = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!header) {
        throw new Error("telegramChannel: inbound request missing Telegram secret-token header.");
      }
      if (!constantTimeCompare(secretToken, header)) {
        throw new Error("telegramChannel: inbound request secret-token mismatch.");
      }
    },
  });
}
