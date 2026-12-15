import type { ChannelResolveSession } from "#channel/channel-operations.js";
import type { Session } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createLogger, logError } from "#context/logging.js";
import type { Cause } from "#protocol/session-events/envelope.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { readNonEmptyString } from "#shared/guards.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  buildSlackBinding,
  buildSlackWorkspaceHandle,
  slackSessionTargetOf,
  slackSessionToken,
} from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import { isSlackCodeChannel } from "#channels/slack/code-channel.js";
import type { SlackEventEnvelope } from "#channels/slack/inbound.js";
import { clearSlackStatus } from "#channels/slack/session-status.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import type {
  SlackChannelConfig,
  SlackStopContext,
  SlackStopEvent,
  SlackStopResult,
} from "#channels/slack/types.js";

const log = createLogger("slack.stop");

const CANCEL_SETTLE_TIMEOUT_MS = 10_000;
const SESSION_READ_TIMEOUT_MS = 5_000;

interface SessionTurnState {
  readonly active?: {
    readonly ownerPrincipalId?: string;
    readonly turnId: string;
  };
  readonly hasPendingDelivery: boolean;
  readonly latestOwnerPrincipalId?: string;
  readonly pendingOwnerPrincipalId?: string;
}

type SessionReadResult =
  | { readonly kind: "none" }
  | { readonly kind: "read-failed" }
  | { readonly kind: "ok"; readonly state: SessionTurnState; readonly view: SessionView };

export function parseSlackStopEvent(
  envelope: SlackEventEnvelope,
  installationTeamId: string | undefined,
  codeChannels: boolean,
): SlackStopEvent | undefined {
  const { event } = envelope;
  if (event.type !== "agent_session_stopped") return undefined;
  const channelId = readNonEmptyString(event.channel);
  if (channelId === undefined) return undefined;
  const threadTs = readNonEmptyString(event.thread_ts);
  if (!codeChannels && threadTs === undefined) return undefined;
  return {
    channelId,
    eventTs: readNonEmptyString(event.event_ts),
    ...(installationTeamId !== undefined && { installationTeamId }),
    raw: event,
    streamingMessageTs: Array.isArray(event.streaming_message_ts)
      ? event.streaming_message_ts.filter((value): value is string => typeof value === "string")
      : [],
    teamId: readNonEmptyString(envelope.team_id),
    threadTs: threadTs ?? "",
    userId: readNonEmptyString(event.user),
  };
}

export async function handleSlackSessionStopped(input: {
  readonly api: SlackTransportOptions | undefined;
  readonly config: SlackChannelConfig;
  readonly event: SlackStopEvent;
  readonly resolveSession: ChannelResolveSession;
}): Promise<void> {
  const { config, event } = input;
  const codeChannel = await isStoppedCodeChannel(input);
  const threadTs = codeChannel ? "" : event.threadTs;
  const stopEvent = threadTs === event.threadTs ? event : { ...event, threadTs };
  const { slack, thread } = buildSlackBinding({
    api: input.api,
    botToken: config.credentials?.botToken,
    channelId: stopEvent.channelId,
    codeChannel,
    installationTeamId: stopEvent.installationTeamId,
    teamId: stopEvent.teamId,
    threadTs,
  });
  const token = slackSessionToken(slackSessionTargetOf(slack));
  const defaultAuth =
    stopEvent.userId === undefined
      ? null
      : buildSlackAuthContext({
          channelId: stopEvent.channelId,
          installationTeamId: stopEvent.installationTeamId,
          teamId: stopEvent.teamId,
          threadTs,
          userId: stopEvent.userId,
        });

  const session = await input.resolveSession(token);
  const read = await readSessionTurnState(session);
  if (read.kind === "read-failed") return;

  const turnState = read.kind === "ok" ? read.state : undefined;
  const decision =
    config.onStop !== undefined
      ? await authorizeStop(config.onStop, { defaultAuth, slack, thread }, stopEvent)
      : authorizeDefaultStop(config, defaultAuth, turnState);
  if (decision === null) return;

  const statusTeamId = stopEvent.installationTeamId ?? stopEvent.teamId;
  const priorView = read.kind === "ok" ? read.view : undefined;
  if (session === undefined || turnState === undefined || !isWorkActive(turnState)) {
    if (
      config.onStop !== undefined &&
      (await hasRunningWork(input.resolveSession, token, session, priorView))
    ) {
      return;
    }
    await clearSlackStatus({ slack, thread }, { clearSession: true, teamId: statusTeamId });
    return;
  }

  if (config.onStop !== undefined) {
    const live = await input.resolveSession(token);
    if (live === undefined) {
      await clearSlackStatus({ slack, thread }, { clearSession: true, teamId: statusTeamId });
      return;
    }
    const resumedView = live.id === session.id ? priorView : undefined;
    const latest = await readSessionTurnState(live, resumedView);
    if (latest.kind === "read-failed") return;
    if (latest.kind === "none" || !isWorkActive(latest.state)) {
      await clearSlackStatus({ slack, thread }, { clearSession: true, teamId: statusTeamId });
      return;
    }
    if (
      live.id !== session.id ||
      (turnState.active !== undefined && latest.state.active?.turnId !== turnState.active.turnId)
    ) {
      return;
    }
  }

  const cancelOptions: { readonly auth?: SessionAuthContext; readonly turnId?: string } = {
    ...(decision.auth !== null && { auth: decision.auth }),
    ...(turnState.active !== undefined && { turnId: turnState.active.turnId }),
  };
  const cancelled = await cancelledARunningTurn(
    session,
    Object.keys(cancelOptions).length > 0 ? cancelOptions : undefined,
  );
  if (!cancelled && !(await hasRunningWork(input.resolveSession, token, session, priorView))) {
    await clearSlackStatus({ slack, thread }, { clearSession: true, teamId: statusTeamId });
  }
}

async function isStoppedCodeChannel(input: {
  readonly api: SlackTransportOptions | undefined;
  readonly config: SlackChannelConfig;
  readonly event: SlackStopEvent;
}): Promise<boolean> {
  if (input.config.codeChannels !== true) return false;
  if (input.event.threadTs === "") return true;
  const workspace = buildSlackWorkspaceHandle({
    api: input.api,
    botToken: input.config.credentials?.botToken,
    installationTeamId: input.event.installationTeamId,
    teamId: input.event.teamId,
  });
  return await isSlackCodeChannel(input.event.channelId, workspace.request);
}

function hasCustomAccessHooks(config: SlackChannelConfig): boolean {
  return (
    config.onAppMention !== undefined ||
    config.onDirectMessage !== undefined ||
    config.onMessage !== undefined ||
    config.onMessageEdited !== undefined ||
    config.onAnswers !== undefined
  );
}

function authorizeDefaultStop(
  config: SlackChannelConfig,
  defaultAuth: SessionAuthContext | null,
  turnState: SessionTurnState | undefined,
): SlackStopResult {
  if (defaultAuth === null) return null;
  const ownerPrincipalId =
    turnState === undefined
      ? undefined
      : turnState.active !== undefined
        ? turnState.active.ownerPrincipalId
        : turnState.hasPendingDelivery
          ? turnState.pendingOwnerPrincipalId
          : turnState.latestOwnerPrincipalId;
  if (ownerPrincipalId !== undefined) {
    return defaultAuth.principalId === ownerPrincipalId ? { auth: defaultAuth } : null;
  }
  return hasCustomAccessHooks(config) ? null : { auth: defaultAuth };
}

async function authorizeStop(
  onStop: NonNullable<SlackChannelConfig["onStop"]>,
  ctx: SlackStopContext,
  event: SlackStopEvent,
): Promise<SlackStopResult> {
  try {
    return (await onStop(ctx, event)) ?? null;
  } catch (error) {
    logError(log, "onStop handler failed", error, { channelId: event.channelId });
    return null;
  }
}

function isWorkActive(state: SessionTurnState): boolean {
  return state.active !== undefined || state.hasPendingDelivery;
}

async function readSessionTurnState(
  session: Session | undefined,
  existingView?: SessionView,
): Promise<SessionReadResult> {
  if (session === undefined) return { kind: "none" };
  const view = existingView ?? emptySessionView();
  const startIndex = existingView?.position ?? 0;
  try {
    for await (const event of session.stream({
      follow: false,
      signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS),
      startIndex,
    })) {
      foldReceivedEvent(view, event);
    }
  } catch (error) {
    if (SessionNotActiveError.is(error)) return { kind: "none" };
    logError(log, "failed to read session state for Slack stop", error, { sessionId: session.id });
    return { kind: "read-failed" };
  }
  const active = activeTurn(view);
  const latestTurn =
    view.session.latestTurnId === undefined ? undefined : view.turns[view.session.latestTurnId];
  const ownerOf = (turn: { readonly cause: Cause } | undefined) => {
    if (turn === undefined || !("deliveryId" in turn.cause)) return undefined;
    return view.deliveries[turn.cause.deliveryId]?.principal?.id;
  };
  const consumedByTurns = new Set(
    Object.values(view.turns)
      .map((turn) => ("deliveryId" in turn.cause ? turn.cause.deliveryId : undefined))
      .filter((id): id is string => id !== undefined),
  );
  const pending = Object.values(view.deliveries).findLast(
    (entry) => entry.status === "admitted" && !consumedByTurns.has(entry.deliveryId),
  );
  return {
    kind: "ok",
    state: {
      ...(active !== undefined && {
        active: {
          ...(ownerOf(active) !== undefined && { ownerPrincipalId: ownerOf(active) }),
          turnId: active.turnId,
        },
      }),
      hasPendingDelivery: pending !== undefined,
      ...(ownerOf(latestTurn) !== undefined && { latestOwnerPrincipalId: ownerOf(latestTurn) }),
      ...(pending?.principal?.id !== undefined && {
        pendingOwnerPrincipalId: pending.principal.id,
      }),
    },
    view,
  };
}

async function hasRunningWork(
  resolveSession: ChannelResolveSession,
  token: string,
  priorSession: Session | undefined,
  priorView: SessionView | undefined,
): Promise<boolean> {
  const live = await resolveSession(token);
  if (live === undefined) return false;
  const resumedView =
    priorSession !== undefined && live.id === priorSession.id ? priorView : undefined;
  const read = await readSessionTurnState(live, resumedView);
  if (read.kind === "read-failed") return true;
  return read.kind === "ok" && isWorkActive(read.state);
}

async function cancelledARunningTurn(
  session: Session,
  options: { readonly auth?: SessionAuthContext; readonly turnId?: string } | undefined,
): Promise<boolean> {
  try {
    const delivery = await session.cancel(options);
    const { outcome } = await delivery.result({
      signal: AbortSignal.timeout(CANCEL_SETTLE_TIMEOUT_MS),
    });
    return outcome !== "ignored";
  } catch (error) {
    if (SessionNotActiveError.is(error)) return false;
    if (error instanceof DOMException && error.name === "TimeoutError") {
      log.warn("timed out waiting for turn cancel to settle after Slack stop", {
        sessionId: session.id,
      });
      return true;
    }
    throw error;
  }
}
