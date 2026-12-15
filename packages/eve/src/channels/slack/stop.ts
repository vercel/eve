import type { ChannelFrom } from "#channel/channel-operations.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createLogger, logError } from "#context/logging.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  buildSlackBinding,
  buildSlackWorkspaceHandle,
  slackSessionToken,
} from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import { isSlackCodeChannel, type SlackRequest } from "#channels/slack/code-channel.js";
import type { SlackEvent, SlackEventEnvelope } from "#channels/slack/inbound.js";
import { setSlackSessionStatus } from "#channels/slack/session-status.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import type {
  SlackChannelConfig,
  SlackChannelState,
  SlackSessionTarget,
  SlackStopContext,
  SlackStopEvent,
  SlackStopResult,
  SlackThread,
} from "#channels/slack/types.js";

const log = createLogger("slack.stop");

const CANCEL_SETTLE_TIMEOUT_MS = 10_000;

export interface ParsedSlackStop {
  readonly channelId: string;
  readonly eventTs: string | undefined;
  readonly raw: Record<string, unknown>;
  readonly rawThreadTs: string | undefined;
  readonly streamingMessageTs: readonly string[];
  readonly userId: string | undefined;
}

export function parseSlackStopEvent(event: SlackEvent): ParsedSlackStop | undefined {
  if (event.type !== "agent_session_stopped") return undefined;
  const channelId =
    typeof event.channel === "string" && event.channel.length > 0 ? event.channel : undefined;
  if (channelId === undefined) return undefined;
  const rawThreadTs =
    typeof event.thread_ts === "string" && event.thread_ts.length > 0 ? event.thread_ts : undefined;
  const userId = typeof event.user === "string" && event.user.length > 0 ? event.user : undefined;
  const eventTs =
    typeof event.event_ts === "string" && event.event_ts.length > 0 ? event.event_ts : undefined;
  const streamingMessageTs = Array.isArray(event.streaming_message_ts)
    ? event.streaming_message_ts.filter((value): value is string => typeof value === "string")
    : [];
  return { channelId, eventTs, raw: event, rawThreadTs, streamingMessageTs, userId };
}

export async function handleSlackSessionStopped(input: {
  readonly api: SlackTransportOptions | undefined;
  readonly config: SlackChannelConfig;
  readonly envelope: SlackEventEnvelope;
  readonly fallbackOnEvent?: () => Promise<void>;
  readonly from: ChannelFrom<SlackChannelState>;
  readonly installationTeamId: string | undefined;
  readonly parsed: ParsedSlackStop;
}): Promise<void> {
  const { parsed } = input;
  const teamId = typeof input.envelope.team_id === "string" ? input.envelope.team_id : undefined;
  const workspaceRequest = buildSlackWorkspaceHandle({
    api: input.api,
    botToken: input.config.credentials?.botToken,
    installationTeamId: input.installationTeamId,
    teamId,
  }).request;
  const target = await resolveSlackStopTarget({
    channelId: parsed.channelId,
    codeChannels: input.config.codeChannels === true,
    rawThreadTs: parsed.rawThreadTs,
    request: workspaceRequest,
  });
  if (target === undefined) {
    await input.fallbackOnEvent?.();
    return;
  }

  const codeChannel = target.codeChannel === true;
  const threadTs = codeChannel ? "" : target.threadTs;
  const { slack, thread } = buildSlackBinding({
    api: input.api,
    botToken: input.config.credentials?.botToken,
    channelId: target.channelId,
    codeChannel,
    installationTeamId: input.installationTeamId,
    teamId,
    threadTs,
  });
  const defaultAuth =
    parsed.userId === undefined
      ? null
      : buildSlackAuthContext({
          channelId: target.channelId,
          installationTeamId: input.installationTeamId,
          teamId,
          threadTs,
          userId: parsed.userId,
        });
  const stopEvent: SlackStopEvent = {
    channelId: target.channelId,
    eventTs: parsed.eventTs,
    ...(input.installationTeamId !== undefined && { installationTeamId: input.installationTeamId }),
    raw: parsed.raw,
    streamingMessageTs: parsed.streamingMessageTs,
    teamId,
    threadTs,
    userId: parsed.userId,
  };
  const decision = await authorizeStop(
    input.config.onStop,
    { defaultAuth, slack, thread },
    stopEvent,
  );
  if (decision === null) return;

  const token = slackSessionToken(target);
  const cancelled = await cancelledARunningTurn(input.from, token, decision.auth);
  if (!cancelled) {
    await clearStaleStoppedStatus(thread, slack.request, target, teamId);
  }
}

async function resolveSlackStopTarget(input: {
  readonly channelId: string;
  readonly codeChannels: boolean;
  readonly rawThreadTs: string | undefined;
  readonly request: SlackRequest;
}): Promise<SlackSessionTarget | undefined> {
  if (input.codeChannels) {
    if (
      input.rawThreadTs === undefined ||
      (await isSlackCodeChannel(input.channelId, input.request))
    ) {
      return { channelId: input.channelId, codeChannel: true };
    }
  }
  if (input.rawThreadTs === undefined) return undefined;
  return { channelId: input.channelId, threadTs: input.rawThreadTs };
}

async function authorizeStop(
  onStop: SlackChannelConfig["onStop"],
  ctx: SlackStopContext,
  event: SlackStopEvent,
): Promise<Exclude<SlackStopResult, null> | null> {
  if (onStop === undefined) return { auth: ctx.defaultAuth };
  try {
    const decision = await onStop(ctx, event);
    return decision ?? null;
  } catch (error) {
    logError(log, "onStop handler failed", error, { channelId: event.channelId });
    return null;
  }
}

async function cancelledARunningTurn(
  from: ChannelFrom<SlackChannelState>,
  token: string,
  auth: SessionAuthContext | null,
): Promise<boolean> {
  try {
    const delivery = await from(token).cancel(auth === null ? undefined : { auth });
    const { outcome } = await delivery.result({
      signal: AbortSignal.timeout(CANCEL_SETTLE_TIMEOUT_MS),
    });
    return outcome !== "ignored";
  } catch (error) {
    if (SessionNotActiveError.is(error)) return false;
    if (error instanceof DOMException && error.name === "TimeoutError") {
      log.warn("timed out waiting for turn cancel to settle after Slack stop", { token });
      return true;
    }
    throw error;
  }
}

async function clearStaleStoppedStatus(
  thread: SlackThread,
  request: SlackRequest,
  target: SlackSessionTarget,
  teamId: string | undefined,
): Promise<void> {
  if (target.codeChannel === true) {
    await setSlackSessionStatus(request, target, "active", { teamId });
    return;
  }
  await Promise.all([
    setSlackSessionStatus(request, target, "active", { teamId }),
    thread.startTyping(),
  ]);
}
