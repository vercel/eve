import type { DiscordApplicationId } from "#channels/discord/api.js";
import type { DiscordBotToken } from "#channels/discord/api.js";
import type { DiscordPublicKey } from "#channels/discord/verify.js";
import type { DiscordWebhookVerifier } from "#channels/discord/verify.js";

/** Credentials for the Discord channel and its API. */
export interface DiscordChannelCredentials {
  readonly applicationId?: DiscordApplicationId;
  readonly botToken?: DiscordBotToken;
  readonly publicKey?: DiscordPublicKey;
  readonly webhookVerifier?: DiscordWebhookVerifier;
}
