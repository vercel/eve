import type { SessionAuthContext } from "#channel/types.js";
import type { SlackChannelState } from "#channels/slack/types.js";

interface SlackAuthContextInput {
  readonly actionToken?: string;
  readonly channelId: string;
  readonly email?: string;
  readonly fullName?: string;
  readonly installationTeamId?: string | null;
  readonly isBot?: boolean;
  readonly teamId?: string | null;
  readonly threadTs?: string;
  readonly userId: string;
  readonly userName?: string;
}

export function slackUserIdFromAuthContext(auth: SessionAuthContext | null): string | undefined {
  if (auth?.authenticator !== "slack-webhook") return undefined;
  const userId = auth.attributes.user_id;
  return typeof userId === "string" && userId.length > 0 ? userId : undefined;
}

const SLACK_USER_PRINCIPAL_RE = /^slack:(?:[TE][A-Z0-9]+:)?([UW][A-Z0-9]+)$/u;

export function slackUserIdForPrincipal(
  state: Pick<SlackChannelState, "slackUsersByPrincipal">,
  principalId: string | undefined,
): string | undefined {
  if (principalId === undefined) return undefined;
  const mapped = state.slackUsersByPrincipal?.[principalId];
  if (mapped !== undefined) return mapped;
  return SLACK_USER_PRINCIPAL_RE.exec(principalId)?.[1];
}

export function buildSlackAuthContext(input: SlackAuthContextInput): SessionAuthContext {
  const isBot = input.isBot === true;
  const identityTeamId = input.installationTeamId || input.teamId;
  const principalId = identityTeamId
    ? isBot
      ? `slack:${identityTeamId}:bot:${input.userId}`
      : `slack:${identityTeamId}:${input.userId}`
    : isBot
      ? `slack:bot:${input.userId}`
      : `slack:${input.userId}`;

  const attributes: Record<string, string> = {
    author_type: isBot ? "bot" : "user",
    channel_id: input.channelId,
    user_id: input.userId,
  };
  if (input.threadTs) attributes.thread_ts = input.threadTs;
  if (input.userName) attributes.user_name = input.userName;
  if (input.fullName) attributes.full_name = input.fullName;
  if (input.email) attributes.email = input.email;
  if (input.teamId) attributes.team_id = input.teamId;
  if (input.actionToken) attributes.action_token = input.actionToken;

  return {
    attributes,
    authenticator: "slack-webhook",
    issuer: identityTeamId ? `slack:${identityTeamId}` : "slack",
    principalId,
    principalType: isBot ? "service" : "user",
  };
}
