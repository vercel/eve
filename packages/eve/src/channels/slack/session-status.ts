import { createLogger, logError } from "#context/logging.js";
import type { SlackApiResponse } from "#channels/slack/api.js";
import type { SlackContext, SlackHandle } from "#channels/slack/types.js";

const log = createLogger("slack.session-status");

export type SlackSessionStatus = "active" | "processing" | "suspended";

export type SlackSessionStatusResult = "ok" | "skipped" | "unsupported" | "failed";

/** The Agent Session lifecycle status eve last recorded for the conversation. */
export interface SlackAgentSessionStatus {
  readonly atMs: number;
  readonly failedAtMs?: number;
  readonly status: SlackSessionStatus | "unsupported" | "failed";
}

export type SlackSessionHandle = Pick<
  SlackHandle,
  "channelId" | "codeChannel" | "request" | "teamId" | "threadTs"
>;

const MISSING_STOP_SUBSCRIPTION_WARNING = "missing_agent_session_stopped_event_subscription";
const MAX_WARNED_TEAMS = 1_000;
const warnedMissingStopSubscription = new Set<string>();

const UNSUPPORTED_SESSION_ERRORS: ReadonlySet<string> = new Set([
  "feature_disabled",
  "feature_not_enabled",
  "missing_scope",
  "not_agent_app",
  "not_authorized",
  "unknown_method",
]);

function hasSlackWarning(response: SlackApiResponse, warning: string): boolean {
  if (
    typeof response.warning === "string" &&
    response.warning.split(",").some((entry) => entry.trim() === warning)
  ) {
    return true;
  }
  const metadata = response.response_metadata as { readonly warnings?: unknown } | undefined;
  return (
    Array.isArray(metadata?.warnings) &&
    metadata.warnings.some((entry) => typeof entry === "string" && entry.trim() === warning)
  );
}

function warnMissingStopSubscriptionOnce(teamId: string | undefined, channelId: string): void {
  const key = teamId ?? "default";
  if (warnedMissingStopSubscription.has(key)) return;
  if (warnedMissingStopSubscription.size >= MAX_WARNED_TEAMS) {
    warnedMissingStopSubscription.clear();
  }
  warnedMissingStopSubscription.add(key);
  log.warn(
    "Slack app is not subscribed to agent_session_stopped; native Stop is disabled until you subscribe to agent_session_stopped under Event Subscriptions",
    { channelId, ...(teamId !== undefined && { teamId }) },
  );
}

export async function setSlackSessionStatus(
  slack: SlackSessionHandle,
  status: SlackSessionStatus,
  teamId: string | undefined = slack.teamId,
): Promise<SlackSessionStatusResult> {
  if (!slack.channelId) return "skipped";
  if (!slack.codeChannel && !slack.threadTs) return "skipped";
  const body = slack.codeChannel
    ? { channel_id: slack.channelId, status }
    : { channel_id: slack.channelId, status, thread_ts: slack.threadTs };
  try {
    const response = await slack.request("agents.sessions.setStatus", body);
    if (response.ok === true) {
      if (hasSlackWarning(response, MISSING_STOP_SUBSCRIPTION_WARNING)) {
        warnMissingStopSubscriptionOnce(teamId, slack.channelId);
      }
      return "ok";
    }
    const error = typeof response.error === "string" ? response.error : undefined;
    if (!slack.codeChannel && error !== undefined && UNSUPPORTED_SESSION_ERRORS.has(error)) {
      log.debug("agents.sessions.setStatus unavailable for this Slack app", {
        channelId: slack.channelId,
        error,
        status,
      });
      return "unsupported";
    }
    log.warn("agents.sessions.setStatus returned not-ok", {
      channelId: slack.channelId,
      error: response.error,
      status,
    });
    return "failed";
  } catch (error) {
    logError(log, "agents.sessions.setStatus threw", error, {
      channelId: slack.channelId,
      status,
    });
    return "failed";
  }
}

export async function clearSlackStatus(
  ctx: SlackContext,
  options?: {
    readonly clearSession?: boolean;
    readonly clearTyping?: boolean;
    readonly teamId?: string;
  },
): Promise<void> {
  if (ctx.slack === undefined) {
    if (options?.clearTyping !== false) await ctx.thread.startTyping();
    return;
  }
  if (ctx.slack.codeChannel) {
    await ctx.thread.startTyping();
    return;
  }
  const tasks: Promise<unknown>[] = [];
  if (options?.clearTyping !== false) tasks.push(ctx.thread.startTyping());
  if (options?.clearSession === true) {
    tasks.push(setSlackSessionStatus(ctx.slack, "active", options.teamId));
  }
  if (tasks.length > 0) await Promise.all(tasks);
}
