import { createLogger, logError } from "#context/logging.js";
import type { SlackApiResponse } from "#channels/slack/api.js";
import type { SlackRequest } from "#channels/slack/code-channel.js";
import type { SlackSessionTarget, SlackThread } from "#channels/slack/types.js";

const log = createLogger("slack.session-status");

export type SlackSessionStatus = "active" | "processing" | "suspended";

export type SlackSessionStatusResult = "ok" | "skipped" | "unsupported" | "failed";

/** The Agent Session lifecycle status eve last recorded for the conversation. */
export interface SlackAgentSessionStatus {
  readonly atMs: number;
  readonly status: SlackSessionStatus | "unsupported";
}

const MISSING_STOP_SUBSCRIPTION_WARNING = "missing_agent_session_stopped_event_subscription";
const MAX_WARNED_TEAMS = 1_000;
const warnedMissingStopSubscription = new Set<string>();

const UNSUPPORTED_SESSION_ERRORS: ReadonlySet<string> = new Set([
  "feature_not_enabled",
  "missing_scope",
  "not_agent_app",
  "not_authorized",
  "unknown_method",
]);

const receivedSessionStatuses = new WeakMap<SlackThread, SlackSessionStatusResult>();

export function recordReceivedSessionStatus(
  thread: SlackThread,
  result: SlackSessionStatusResult,
): void {
  receivedSessionStatuses.set(thread, result);
}

export function receivedSessionStatus(thread: SlackThread): SlackSessionStatusResult | undefined {
  return receivedSessionStatuses.get(thread);
}

function warningList(response: SlackApiResponse): string[] {
  const warnings: string[] = [];
  if (typeof response.warning === "string") {
    for (const entry of response.warning.split(",")) {
      const trimmed = entry.trim();
      if (trimmed.length > 0) warnings.push(trimmed);
    }
  }
  const metadata = response.response_metadata as { readonly warnings?: unknown } | undefined;
  if (Array.isArray(metadata?.warnings)) {
    for (const entry of metadata.warnings) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        warnings.push(entry.trim());
      }
    }
  }
  return warnings;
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
  request: SlackRequest,
  target: SlackSessionTarget,
  status: SlackSessionStatus,
  options?: { readonly teamId?: string },
): Promise<SlackSessionStatusResult> {
  if (!target.channelId) return "skipped";
  if (target.codeChannel !== true && !target.threadTs) return "skipped";
  const body =
    target.codeChannel === true
      ? { channel_id: target.channelId, status }
      : { channel_id: target.channelId, status, thread_ts: target.threadTs };
  try {
    const response = await request("agents.sessions.setStatus", body);
    if (response.ok === true) {
      if (warningList(response).includes(MISSING_STOP_SUBSCRIPTION_WARNING)) {
        warnMissingStopSubscriptionOnce(options?.teamId, target.channelId);
      }
      return "ok";
    }
    const error = typeof response.error === "string" ? response.error : undefined;
    if (
      target.codeChannel !== true &&
      error !== undefined &&
      UNSUPPORTED_SESSION_ERRORS.has(error)
    ) {
      log.debug("agents.sessions.setStatus unavailable for this Slack app", {
        channelId: target.channelId,
        error,
        status,
      });
      return "unsupported";
    }
    log.warn("agents.sessions.setStatus returned not-ok", {
      channelId: target.channelId,
      error: response.error,
      status,
    });
    return "failed";
  } catch (error) {
    logError(log, "agents.sessions.setStatus threw", error, {
      channelId: target.channelId,
      status,
    });
    return "failed";
  }
}
