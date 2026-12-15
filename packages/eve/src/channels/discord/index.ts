/**
 * Instrumentation metadata the channel's `metadata` callback reports for
 * Discord sessions, used for tracing and observability.
 */
export interface DiscordInstrumentationMetadata extends Record<string, unknown> {
  /** Originating Discord channel id, or `null` when unavailable. */
  readonly channelId: string | null;
  /** Originating Discord guild id, or `null` when the interaction was not in a guild. */
  readonly guildId: string | null;
}

export {
  discordChannel,
  type DiscordChannel,
  type DiscordChannelConfig,
  type DiscordChannelContext,
  type DiscordChannelCredentials,
  type DiscordChannelEvents,
  type DiscordChannelState,
  type DiscordCommandResult,
  type DiscordContext,
  type DiscordEventContext,
  type DiscordHandle,
  type DiscordAnswerContext,
  type DiscordAnswerInteraction,
  type DiscordAnswerResult,
  type DiscordReceiveTarget,
  type DiscordRequestOptions,
} from "#channels/discord/discordChannel.js";

export {
  discordContinuationToken,
  type DiscordApiOptions,
  type DiscordApiResponse,
  type DiscordApplicationId,
  type DiscordBotToken,
  type DiscordFetch,
  type DiscordMessageBody,
  type DiscordPostedMessage,
} from "#channels/discord/api.js";

export {
  type DiscordAttachment,
  type DiscordCommandInteraction,
  type DiscordCommandOption,
  type DiscordComponentInteraction,
  type DiscordInboundContext,
  type DiscordInteraction,
  type DiscordInteractionBase,
  type DiscordMember,
  type DiscordModalSubmitInteraction,
  type DiscordUser,
} from "#channels/discord/inbound.js";

export { defaultDiscordAuth, defaultDiscordMessageAuth } from "#channels/discord/defaults.js";

export type {
  DiscordGatewayConfig,
  DiscordGatewayMessage,
  DiscordMessageResult,
  DiscordMessageResultOrPromise,
  DiscordStartThreadOptions,
  DiscordThreadAutoArchiveMinutes,
} from "#channels/discord/messages.js";

export { type DiscordPublicKey, type DiscordWebhookVerifier } from "#channels/discord/verify.js";
