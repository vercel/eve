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
  teamsChannel,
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
  type TeamsAnswerResult,
  type TeamsInvokeResult,
  type TeamsPersonalSessionMode,
  type TeamsReceiveTarget,
  type TeamsRequestOptions,
  type TeamsRespondOptions,
  type TeamsSendOptions,
  type TeamsSessionKeyContext,
  type TeamsSessionKeyResolver,
  type TeamsSessionOperations,
  type TeamsSessionScope,
  type TeamsThread,
} from "#channels/teams/teamsChannel.js";

export {
  teamsContinuationToken,
  teamsMessageContinuationToken,
  teamsSpeakerContinuationToken,
  type TeamsAccessTokenResult,
  type TeamsApiOptions,
  type TeamsApiResponse,
  type TeamsAppId,
  type TeamsAppPassword,
  type TeamsAttachment,
  type TeamsChannelAccount,
  type TeamsFetch,
  type TeamsMention,
  type TeamsMessageBody,
  type TeamsOutboundActivity,
  type TeamsPostedActivity,
  type TeamsTenantId,
  type TeamsTokenProvider,
} from "#channels/teams/api.js";

export {
  type TeamsActivity,
  type TeamsActivityBase,
  type TeamsConversationAccount,
  type TeamsConversationScope,
  type TeamsConversationUpdateActivity,
  type TeamsInboundContext,
  type TeamsInvokeActivity,
  type TeamsMessageActivity,
} from "#channels/teams/inbound.js";

export { type TeamsFilesConfig, type TeamsFilesPolicy } from "#channels/teams/attachments.js";

export { defaultTeamsAuth } from "#channels/teams/defaults.js";

export { type TeamsWebhookVerifier } from "#channels/teams/verify.js";
