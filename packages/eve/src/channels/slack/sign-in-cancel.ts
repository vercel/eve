import type { ChannelFrom } from "#channel/channel-operations.js";
import { sendSlackResponseUrl } from "@chat-adapter/slack/api";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { createLogger } from "#context/logging.js";
import type {
  SlackChannelConfig,
  SlackChannelState,
  SlackSessionTarget,
} from "#channels/slack/types.js";
import {
  extractSlackSpeakerSuffix,
  hasSlackMultiAppPrefix,
  hasSlackSpeakerSuffix,
  slackSessionToken,
  type SlackMultiAppIdentity,
} from "#channels/slack/api.js";

const log = createLogger("slack.interactions");

export const SIGN_IN_CANCEL_ACTION_ID = "eve_sign_in:cancel";

export const SIGN_IN_CONNECT_ACTION_ID = "eve_sign_in:connect";

export type SignInCancelTarget = SlackSessionTarget & { readonly turnId: string };

export function parseSignInCancelTarget(value: unknown): SignInCancelTarget | undefined {
  if (typeof value !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { channelId, codeChannel, continuationToken, threadTs, turnId } = parsed as Record<
    string,
    unknown
  >;
  if (typeof channelId !== "string" || typeof turnId !== "string") return undefined;
  const tokenPart =
    typeof continuationToken === "string" && continuationToken.length > 0
      ? { continuationToken }
      : undefined;
  if (codeChannel === true) return { channelId, codeChannel, ...tokenPart, turnId };
  return typeof threadTs === "string" ? { channelId, ...tokenPart, threadTs, turnId } : undefined;
}

export function dispatchSignInCancel(
  raw: Record<string, unknown>,
  ctx: {
    readonly from: ChannelFrom<SlackChannelState>;
    readonly waitUntil: (task: Promise<unknown>) => void;
  },
  options?: {
    readonly multiApp?: SlackMultiAppIdentity;
    readonly sessionKey?: SlackChannelConfig["sessionKey"];
  },
): boolean {
  const responseUrl = typeof raw.response_url === "string" ? raw.response_url : undefined;
  if (findAction(raw, SIGN_IN_CONNECT_ACTION_ID) !== undefined) {
    if (responseUrl !== undefined) ctx.waitUntil(removePrompt(responseUrl));
    return true;
  }
  const target = parseSignInCancelTarget(findAction(raw, SIGN_IN_CANCEL_ACTION_ID)?.value);
  if (target === undefined) return false;
  const targetToken = slackSessionToken(target);
  if (options?.multiApp !== undefined && !hasSlackMultiAppPrefix(targetToken, options.multiApp)) {
    log.warn("dropped sign-in cancel: target token does not belong to receiving Slack app");
    return true;
  }
  if (
    options?.sessionKey === "speaker" &&
    !target.channelId.startsWith("D") &&
    extractSlackSpeakerSuffix(targetToken) !== undefined
  ) {
    const clickerId =
      isObjectRecord(raw.user) && typeof raw.user.id === "string" ? raw.user.id : "";
    if (!hasSlackSpeakerSuffix(targetToken, clickerId)) {
      log.warn("dropped sign-in cancel: target token does not belong to clicking speaker");
      return true;
    }
  }
  ctx.waitUntil(cancelHeldSignIn({ responseUrl, target }, ctx));
  return true;
}

interface SignInCancel {
  readonly responseUrl: string | undefined;
  readonly target: SignInCancelTarget;
}

function findAction(
  raw: Record<string, unknown>,
  actionId: string,
): Record<string, unknown> | undefined {
  const actions = Array.isArray(raw.actions) ? (raw.actions as unknown[]) : [];
  return actions.find(
    (entry): entry is Record<string, unknown> =>
      isObjectRecord(entry) && entry.action_id === actionId,
  );
}

async function cancelHeldSignIn(
  cancel: SignInCancel,
  ctx: { readonly from: ChannelFrom<SlackChannelState> },
): Promise<void> {
  const { turnId } = cancel.target;
  try {
    await ctx.from(slackSessionToken(cancel.target)).cancel({ turnId });
  } catch (error) {
    if (!SessionNotActiveError.is(error) || error.retryable) {
      log.error("sign-in cancel delivery failed", { error });
      return;
    }
  }
  if (cancel.responseUrl === undefined) return;
  await removePrompt(cancel.responseUrl);
}

async function removePrompt(responseUrl: string): Promise<void> {
  try {
    await sendSlackResponseUrl(responseUrl, { deleteOriginal: true });
  } catch (error) {
    log.warn("failed to remove the sign-in prompt", { error });
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
