import type { ChannelFrom } from "#channel/channel-operations.js";
import { SessionNotActiveError } from "#channel/session-not-active-error.js";
import { sendSlackResponseUrl } from "#compiled/@chat-adapter/slack/api.js";
import { createLogger } from "#internal/logging.js";
import { slackSessionToken } from "#public/channels/slack/api.js";
import type { SlackChannelState, SlackSessionTarget } from "#public/channels/slack/slackChannel.js";
import { isObject } from "#shared/guards.js";

const log = createLogger("slack.interactions");
export const SIGN_IN_CANCEL_ACTION_ID = "eve_sign_in:cancel";
export type SignInCancelTarget = SlackSessionTarget & { readonly turnId: string };

export function parseSignInCancelTarget(value: unknown): SignInCancelTarget | undefined {
  if (typeof value !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (
    !isObject(parsed) ||
    typeof parsed.channelId !== "string" ||
    typeof parsed.turnId !== "string"
  ) {
    return undefined;
  }
  if (parsed.codeChannel === true) {
    return { channelId: parsed.channelId, codeChannel: true, turnId: parsed.turnId };
  }
  return typeof parsed.threadTs === "string"
    ? { channelId: parsed.channelId, threadTs: parsed.threadTs, turnId: parsed.turnId }
    : undefined;
}

export function dispatchSignInCancel(
  raw: Record<string, unknown>,
  ctx: {
    readonly from: ChannelFrom<SlackChannelState>;
    readonly waitUntil: (task: Promise<unknown>) => void;
  },
): boolean {
  const actions = Array.isArray(raw.actions) ? raw.actions : [];
  const action = actions.find((e) => isObject(e) && e.action_id === SIGN_IN_CANCEL_ACTION_ID);
  const target = parseSignInCancelTarget(isObject(action) ? action.value : undefined);
  if (!target) return false;
  const responseUrl = typeof raw.response_url === "string" ? raw.response_url : undefined;
  ctx.waitUntil(
    (async () => {
      try {
        await ctx.from(slackSessionToken(target)).cancel({ turnId: target.turnId });
      } catch (error) {
        if (!SessionNotActiveError.is(error) || error.retryable) {
          log.error("sign-in cancel delivery failed", { error });
          return;
        }
      }
      if (responseUrl) {
        await sendSlackResponseUrl(responseUrl, { deleteOriginal: true }).catch((error: unknown) =>
          log.warn("failed to remove the cancelled sign-in prompt", { error }),
        );
      }
    })(),
  );
  return true;
}
