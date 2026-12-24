import { createLogger } from "#context/logging.js";
import { buildSlackBinding } from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import type {
  SlackChannelConfig,
  SlackAnswerContext,
  SlackAnswerResult,
  SlackAnswerSubmission,
  SlackSessionTarget,
} from "#channels/slack/types.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";

const log = createLogger("slack.interactions");

export async function authorizeAnswer(input: {
  readonly appId?: string;
  readonly deps: {
    readonly api: SlackTransportOptions | undefined;
    readonly config: SlackChannelConfig;
    readonly onAnswers: NonNullable<SlackChannelConfig["onAnswers"]>;
  };
  readonly installationTeamId: string | null | undefined;
  readonly submission: SlackAnswerSubmission;
  readonly target: SlackSessionTarget;
  readonly teamId: string | null | undefined;
}): Promise<SlackAnswerResult> {
  const { channelId, codeChannel, threadTs = "" } = input.target;
  const defaultAuth = buildSlackAuthContext({
    channelId,
    installationTeamId: input.installationTeamId,
    teamId: input.teamId,
    threadTs,
    userId: input.submission.user.id,
    userName: input.submission.user.username ?? input.submission.user.name,
  });
  const { thread, slack } = buildSlackBinding({
    api: input.deps.api,
    ...(input.appId !== undefined && { appId: input.appId }),
    botToken: input.deps.config.credentials?.botToken,
    channelId,
    threadTs,
    codeChannel,
    installationTeamId: input.installationTeamId ?? undefined,
    teamId: input.teamId ?? undefined,
  });
  const ctx: SlackAnswerContext = { defaultAuth, slack, thread };

  try {
    return await input.deps.onAnswers(ctx, input.submission);
  } catch (error) {
    log.error("HITL input response authorization failed", { error });
    return null;
  }
}
