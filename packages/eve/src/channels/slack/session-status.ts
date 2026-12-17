import { createLogger, logError } from "#context/logging.js";
import type { SlackApiResponse } from "#channels/slack/api.js";
import { normalizeSessionTitle } from "#channels/slack/limits.js";
import type { SlackContext, SlackHandle } from "#channels/slack/types.js";

const log = createLogger("slack.session-status");

export type SlackSessionStatus = "active" | "processing" | "suspended";

export type SlackSessionStatusResult = "ok" | "skipped" | "unsupported" | "failed";

export type SlackSessionRenameResult =
  | "ok"
  | "skipped"
  | "session_not_found"
  | "unsupported"
  | "failed";

/** The Agent Session lifecycle status eve last recorded for the conversation. */
export interface SlackAgentSessionStatus {
  readonly atMs: number;
  readonly failedAtMs?: number;
  readonly status: SlackSessionStatus | "unsupported" | "failed";
}

export function isAgentSessionSupported(
  status: SlackAgentSessionStatus | null | undefined,
): boolean {
  return (
    status?.status === "processing" || status?.status === "suspended" || status?.status === "active"
  );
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
  const inline = typeof response.warning === "string" ? response.warning.split(",") : [];
  const meta = (response.response_metadata as { readonly warnings?: unknown } | undefined)
    ?.warnings;
  const list = Array.isArray(meta) ? [...inline, ...meta] : inline;
  return list.some((entry) => typeof entry === "string" && entry.trim() === warning);
}

function warnMissingStopSubscriptionOnce(teamId: string | undefined, channelId: string): void {
  const key = teamId ?? "default";
  if (warnedMissingStopSubscription.has(key)) return;
  if (warnedMissingStopSubscription.size >= MAX_WARNED_TEAMS) warnedMissingStopSubscription.clear();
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
  options?: { readonly title?: string },
): Promise<SlackSessionStatusResult> {
  if (!slack.channelId || (!slack.codeChannel && !slack.threadTs)) return "skipped";
  const normalizedTitle =
    options?.title === undefined ? undefined : normalizeSessionTitle(options.title);
  const body = {
    channel_id: slack.channelId,
    status,
    ...(!slack.codeChannel && { thread_ts: slack.threadTs }),
    ...(normalizedTitle !== undefined && { title: normalizedTitle }),
  };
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
    logError(log, "agents.sessions.setStatus threw", error, { channelId: slack.channelId, status });
    return "failed";
  }
}

export async function renameSlackSession(
  slack: SlackSessionHandle,
  title: string,
): Promise<SlackSessionRenameResult> {
  const normalized = normalizeSessionTitle(title);
  if (normalized === undefined || !slack.channelId || (!slack.codeChannel && !slack.threadTs)) {
    return "skipped";
  }
  const body = {
    channel_id: slack.channelId,
    title: normalized,
    ...(!slack.codeChannel && { thread_ts: slack.threadTs }),
  };
  try {
    const response = await slack.request("agents.sessions.rename", body);
    if (response.ok === true) return "ok";
    const error = typeof response.error === "string" ? response.error : undefined;
    if (error === "session_not_found") return "session_not_found";
    if (!slack.codeChannel && error !== undefined && UNSUPPORTED_SESSION_ERRORS.has(error)) {
      log.debug("agents.sessions.rename unavailable for this Slack app", {
        channelId: slack.channelId,
        error,
      });
      return "unsupported";
    }
    log.warn("agents.sessions.rename returned not-ok", {
      channelId: slack.channelId,
      error: response.error,
    });
    return "failed";
  } catch (error) {
    logError(log, "agents.sessions.rename threw", error, { channelId: slack.channelId });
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
  if (ctx.slack?.codeChannel === true) {
    await ctx.thread.startTyping();
    return;
  }
  const tasks: Promise<unknown>[] = [];
  if (options?.clearTyping !== false) tasks.push(ctx.thread.startTyping());
  if (options?.clearSession === true && ctx.slack !== undefined) {
    tasks.push(setSlackSessionStatus(ctx.slack, "active", options.teamId));
  }
  if (tasks.length > 0) await Promise.all(tasks);
}
