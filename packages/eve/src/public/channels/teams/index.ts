/**
 * Instrumentation metadata for Teams sessions, read from the channel state: the
 * Teams team/channel id (`channelId`), the conversation type (`personal`,
 * `groupChat`, `channel`, or platform value), and the team id. Each field is
 * null when the inbound activity did not include it.
 */
export interface TeamsInstrumentationMetadata extends Record<string, unknown> {
  readonly channelId: string | null;
  readonly conversationType: string | null;
  readonly teamId: string | null;
}

export {
  defaultTeamsAuth,
  teamsChannel,
  type TeamsAnswerResult,
  type TeamsChannel,
  type TeamsChannelConfig,
  type TeamsChannelContext,
  type TeamsChannelCredentials,
  type TeamsChannelEvents,
  type TeamsChannelState,
  type TeamsContext,
  type TeamsEventContext,
  type TeamsHandle,
  type TeamsInboundMessageContext,
  type TeamsInboundResult,
  type TeamsInvokeResult,
  type TeamsReceiveTarget,
  type TeamsRequestOptions,
  type TeamsThread,
} from "#public/channels/teams/teamsChannel.js";

export {
  teamsContinuationToken,
  type TeamsAccessTokenResult,
  type TeamsActivity,
  type TeamsActivityBase,
  type TeamsApiOptions,
  type TeamsApiResponse,
  type TeamsAppId,
  type TeamsAppPassword,
  type TeamsAttachment,
  type TeamsChannelAccount,
  type TeamsConversationAccount,
  type TeamsConversationScope,
  type TeamsConversationUpdateActivity,
  type TeamsFetch,
  type TeamsFilesConfig,
  type TeamsFilesPolicy,
  type TeamsInboundContext,
  type TeamsInvokeActivity,
  type TeamsMention,
  type TeamsMessageActivity,
  type TeamsMessageBody,
  type TeamsOutboundActivity,
  type TeamsPostedActivity,
  type TeamsTenantId,
  type TeamsTokenProvider,
} from "#public/channels/teams/protocol.js";

export { type TeamsWebhookVerifier } from "#public/channels/teams/verify.js";
