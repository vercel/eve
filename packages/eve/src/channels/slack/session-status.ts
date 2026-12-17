import { createLogger, logError } from "#context/logging.js";
import type { SlackApiResponse } from "#channels/slack/api.js";
import { normalizeSessionTitle } from "#channels/slack/limits.js";
import type { SlackChannelState, SlackContext, SlackHandle } from "#channels/slack/types.js";

const log = createLogger("slack.session-status");

export type SlackSessionStatus = "active" | "processing" | "suspended";

export type SlackSessionStatusResult = "ok" | "skipped" | "unsupported" | "failed";

export type SlackSessionRenameResult =
  | "ok"
  | "skipped"
  | "session_not_found"
  | "unsupported"
  | "failed";

/** The Agent Session lifecycle status eve last recorded for the current turn. */
export interface SlackAgentSessionStatus {
  readonly atMs: number;
  readonly failedAtMs?: number;
  readonly status: "processing" | "suspended" | "cleared" | "unsupported" | "failed";
}

export type SlackSessionHandle = Pick<
  SlackHandle,
  "channelId" | "codeChannel" | "request" | "teamId" | "threadTs"
>;

export interface SlackSessionTitleCallbacks {
  readonly get?: () => string | null | undefined;
  readonly isUnsupported?: () => boolean;
  readonly onApplied?: (title: string) => void;
  readonly onCleared?: () => void;
  readonly onDeferred?: (title: string) => void;
}

export function slackSessionTitleCallbacks(state: SlackChannelState): SlackSessionTitleCallbacks {
  return {
    get: () => state.agentSessionTitle,
    isUnsupported: () => state.agentSessionStatus?.status === "unsupported",
    onApplied(title) {
      state.agentSessionTitle = title;
      state.pendingSessionTitle = null;
    },
    onCleared() {
      state.pendingSessionTitle = null;
    },
    onDeferred(title) {
      state.pendingSessionTitle = title;
    },
  };
}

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

type AgentSessionCallResult =
  | { readonly kind: "ok"; readonly response: SlackApiResponse }
  | { readonly kind: "skipped" | "unsupported" | "failed"; readonly error?: string };

async function callAgentSession(
  slack: SlackSessionHandle,
  method: "agents.sessions.setStatus" | "agents.sessions.rename",
  extraBody: Record<string, unknown>,
  logContext?: Record<string, unknown>,
): Promise<AgentSessionCallResult> {
  if (!slack.channelId || (!slack.codeChannel && !slack.threadTs)) return { kind: "skipped" };
  const body = {
    channel_id: slack.channelId,
    ...(!slack.codeChannel && { thread_ts: slack.threadTs }),
    ...extraBody,
  };
  try {
    const response = await slack.request(method, body);
    if (response.ok === true) return { kind: "ok", response };
    const error = typeof response.error === "string" ? response.error : undefined;
    if (method === "agents.sessions.rename" && error === "session_not_found") {
      return { error, kind: "failed" };
    }
    if (!slack.codeChannel && error !== undefined && UNSUPPORTED_SESSION_ERRORS.has(error)) {
      log.debug(`${method} unavailable for this Slack app`, {
        channelId: slack.channelId,
        error,
        ...logContext,
      });
      return { error, kind: "unsupported" };
    }
    log.warn(`${method} returned not-ok`, {
      channelId: slack.channelId,
      error: response.error,
      ...logContext,
    });
    return { error, kind: "failed" };
  } catch (error) {
    logError(log, `${method} threw`, error, { channelId: slack.channelId, ...logContext });
    return { kind: "failed" };
  }
}

export async function applyPendingSessionTitle(
  slack: SlackSessionHandle,
  title: string,
  callbacks: SlackSessionTitleCallbacks,
): Promise<void> {
  const renamed = await renameSlackSession(slack, title);
  if (renamed.result === "ok" && renamed.normalized !== undefined) {
    callbacks.onApplied?.(renamed.normalized);
  } else if (renamed.result !== "session_not_found") {
    callbacks.onCleared?.();
  }
}

export async function setSlackSessionStatus(
  slack: SlackSessionHandle,
  status: SlackSessionStatus,
  teamId: string | undefined = slack.teamId,
  options?: {
    readonly title?: string;
    readonly titleCallbacks?: SlackSessionTitleCallbacks;
  },
): Promise<SlackSessionStatusResult> {
  const normalizedTitle =
    options?.title === undefined ? undefined : normalizeSessionTitle(options.title);
  const outcome = await callAgentSession(
    slack,
    "agents.sessions.setStatus",
    {
      status,
      ...(normalizedTitle !== undefined && { title: normalizedTitle }),
    },
    { status },
  );
  if (outcome.kind !== "ok") {
    if (outcome.kind === "unsupported") options?.titleCallbacks?.onCleared?.();
    return outcome.kind;
  }
  if (hasSlackWarning(outcome.response, MISSING_STOP_SUBSCRIPTION_WARNING)) {
    warnMissingStopSubscriptionOnce(teamId, slack.channelId);
  }
  if (normalizedTitle !== undefined && options?.titleCallbacks !== undefined) {
    if (outcome.response.title === normalizedTitle) {
      options.titleCallbacks.onApplied?.(normalizedTitle);
    } else {
      await applyPendingSessionTitle(slack, normalizedTitle, options.titleCallbacks);
    }
  }
  return "ok";
}

export async function renameSlackSession(
  slack: SlackSessionHandle,
  title: string,
): Promise<{ readonly normalized?: string; readonly result: SlackSessionRenameResult }> {
  const normalized = normalizeSessionTitle(title);
  if (normalized === undefined) return { result: "skipped" };
  const outcome = await callAgentSession(slack, "agents.sessions.rename", { title: normalized });
  if (outcome.kind === "ok") return { normalized, result: "ok" };
  if (outcome.kind === "skipped") return { result: "skipped" };
  if (outcome.error === "session_not_found") return { normalized, result: "session_not_found" };
  return { normalized, result: outcome.kind };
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
