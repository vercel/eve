import { WebhookBodyTooLargeError } from "#channel/webhook-verify.js";
import { createLogger } from "#context/logging.js";
import type { DiscordChannelCredentials } from "#channels/discord/discordChannel.js";
import { verifyDiscordRequest } from "#channels/discord/verify.js";

const log = createLogger("discord.channel");

export async function verifyDiscordInbound(
  req: Request,
  credentials: DiscordChannelCredentials | undefined,
): Promise<string | null> {
  try {
    return await verifyDiscordRequest(req, {
      publicKey: credentials?.webhookVerifier ? undefined : credentials?.publicKey,
      webhookVerifier: credentials?.webhookVerifier,
    });
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw error;
    log.warn("discord inbound verification failed", { error });
    return null;
  }
}
