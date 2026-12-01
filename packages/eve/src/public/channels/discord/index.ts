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
  defaultDiscordAuth,
  defaultDiscordMessageAuth,
  discordChannel,
  type DiscordAnswerContext,
  type DiscordAnswerInteraction,
  type DiscordAnswerResult,
  type DiscordChannel,
  type DiscordChannelConfig,
  type DiscordChannelContext,
  type DiscordChannelCredentials,
  type DiscordChannelEvents,
  type DiscordChannelState,
  type DiscordCommandResult,
  type DiscordContext,
  type DiscordEventContext,
  type DiscordGatewayConfig,
  type DiscordGatewayMessage,
  type DiscordHandle,
  type DiscordMessageResult,
  type DiscordMessageResultOrPromise,
  type DiscordReceiveTarget,
  type DiscordRequestOptions,
  type DiscordStartThreadOptions,
  type DiscordThreadAutoArchiveMinutes,
} from "#public/channels/discord/discordChannel.js";

export {
  discordContinuationToken,
  type DiscordApiOptions,
  type DiscordApiResponse,
  type DiscordApplicationId,
  type DiscordAttachment,
  type DiscordBotToken,
  type DiscordCommandInteraction,
  type DiscordCommandOption,
  type DiscordComponentInteraction,
  type DiscordFetch,
  type DiscordInboundContext,
  type DiscordInteraction,
  type DiscordInteractionBase,
  type DiscordMember,
  type DiscordMessageBody,
  type DiscordModalSubmitInteraction,
  type DiscordPostedMessage,
  type DiscordPublicKey,
  type DiscordUser,
  type DiscordWebhookVerifier,
} from "#public/channels/discord/protocol.js";
