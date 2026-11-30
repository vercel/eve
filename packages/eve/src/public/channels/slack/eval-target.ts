import {
  EVE_EVAL_SLACK_API_URL_ENV,
  EVE_EVAL_SLACK_SIGNING_SECRET_ENV,
  isEveDevEnvironment,
  isEveEvaluationEnvironment,
} from "#internal/application/dev-environment.js";
import type { SlackChannelConfig } from "#public/channels/slack/slackChannel.js";

export const EVAL_SLACK_BOT_TOKEN_PREFIX = "xoxb-eval-";

export function withEvalSlackTarget(config: SlackChannelConfig): SlackChannelConfig {
  const apiBaseUrl = process.env[EVE_EVAL_SLACK_API_URL_ENV];
  const signingSecret = process.env[EVE_EVAL_SLACK_SIGNING_SECRET_ENV];
  if (!isEveDevEnvironment() || !isEveEvaluationEnvironment()) return config;
  if (!apiBaseUrl || !signingSecret) return config;
  return {
    ...config,
    api: { apiBaseUrl },
    credentials: {
      botToken: ({ teamId }) => `${EVAL_SLACK_BOT_TOKEN_PREFIX}${teamId ?? "none"}`,
      signingSecret,
    },
  };
}
