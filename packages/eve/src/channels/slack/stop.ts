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
  deriveSlackContinuationToken,
} from "#channels/slack/api.js";
import { buildSlackAuthContext } from "#channels/slack/auth.js";
import { isSlackCodeChannel } from "#channels/slack/code-channel.js";
import type { SlackEventEnvelope } from "#channels/slack/inbound.js";
import { clearSlackStatus } from "#channels/slack/session-status.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import type { SlackChannelConfig, SlackStopEvent, SlackStopResult } from "#channels/slack/types.js";

const log = createLogger("slack.stop");
const CANCEL_SETTLE_TIMEOUT_MS = 10_000;
const SESSION_READ_TIMEOUT_MS = 5_000;

interface SessionTurnState {
  readonly activeTurnId?: string;
  readonly ownerPrincipalId?: string;
  readonly workActive: boolean;
}

type LiveSessionRead =
  | { readonly kind: "none" }
  | { readonly kind: "read-failed" }
  | {
      readonly kind: "ok";
      readonly session: Session;
      readonly state: SessionTurnState;
      readonly view: SessionView;
    };

export function parseSlackStopEvent(
  envelope: SlackEventEnvelope,
  installationTeamId: string | undefined,
  codeChannels: boolean,
): SlackStopEvent | undefined {
  const { event } = envelope;
  const channelId =
    event.type === "agent_session_stopped" ? readNonEmptyString(event.channel) : undefined;
  const threadTs = readNonEmptyString(event.thread_ts);
  if (channelId === undefined || (!codeChannels && threadTs === undefined)) return undefined;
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
  readonly appId?: string;
  readonly config: SlackChannelConfig;
  readonly event: SlackStopEvent;
  readonly resolveSession: ChannelResolveSession;
}): Promise<void> {
  const { api, appId, config, event, resolveSession } = input;
  const multiApp = config.multiApp === true;
  if (multiApp && (!appId || !event.installationTeamId)) {
    log.warn(
      "dropped Slack stop event: multiApp mode requires api_app_id and installation team id",
      {
        channelId: event.channelId,
      },
    );
    return;
  }
  const multiAppIdentity =
    multiApp && appId && event.installationTeamId
      ? { appId, installationTeamId: event.installationTeamId }
      : undefined;
  const codeChannel =
    config.codeChannels === true &&
    (event.threadTs === "" ||
      (await isSlackCodeChannel(
        event.channelId,
        buildSlackWorkspaceHandle({
          api,
          ...(appId !== undefined && { appId }),
          botToken: config.credentials?.botToken,
          installationTeamId: event.installationTeamId,
          teamId: event.teamId,
        }).request,
      )));
  const threadTs = codeChannel ? "" : event.threadTs;
  const stopEvent = threadTs === event.threadTs ? event : { ...event, threadTs };
  const { slack, thread } = buildSlackBinding({
    api,
    ...(appId !== undefined && { appId }),
    botToken: config.credentials?.botToken,
    channelId: stopEvent.channelId,
    codeChannel,
    installationTeamId: stopEvent.installationTeamId,
    teamId: stopEvent.teamId,
    threadTs,
  });
  const isDirectMessage = stopEvent.channelId.startsWith("D");
  if (config.sessionKey === "speaker" && !codeChannel && !isDirectMessage && !stopEvent.userId) {
    log.warn("dropped Slack stop event: sessionKey speaker mode requires user id", {
      channelId: stopEvent.channelId,
    });
    return;
  }
  const token = deriveSlackContinuationToken({
    channelId: stopEvent.channelId,
    codeChannel,
    isDirectMessage,
    ...(multiAppIdentity !== undefined && { multiApp: multiAppIdentity }),
    sessionKey: config.sessionKey,
    threadTs,
    userId: stopEvent.userId,
  });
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

  const initial = await readLiveTurnState(resolveSession, token);
  if (initial.kind === "read-failed") return;

  const decision = await resolveStopDecision(
    config,
    { defaultAuth, slack, thread },
    stopEvent,
    initial.kind === "ok" ? initial.state : undefined,
  );
  if (decision === null) return;

  const clear = () =>
    clearSlackStatus(
      { slack, thread },
      { clearSession: true, teamId: stopEvent.installationTeamId ?? stopEvent.teamId },
    );

  const target =
    config.onStop !== undefined
      ? await readLiveTurnState(resolveSession, token, initial.kind === "ok" ? initial : undefined)
      : initial;
  if (target.kind === "read-failed") return;
  if (target.kind === "none" || !target.state.workActive) return await clear();
  if (
    initial.kind !== "ok" ||
    !initial.state.workActive ||
    target.session.id !== initial.session.id ||
    (initial.state.activeTurnId !== undefined &&
      target.state.activeTurnId !== initial.state.activeTurnId)
  ) {
    return;
  }

  const cancelOptions = {
    ...(decision.auth !== null && { auth: decision.auth }),
    ...(initial.state.activeTurnId !== undefined && { turnId: initial.state.activeTurnId }),
  };
  const cancelled = await cancelledARunningTurn(
    initial.session,
    Object.keys(cancelOptions).length > 0 ? cancelOptions : undefined,
  );
  if (!cancelled) {
    const after = await readLiveTurnState(resolveSession, token, target);
    if (after.kind === "none" || (after.kind === "ok" && !after.state.workActive)) await clear();
  }
}

async function resolveStopDecision(
  config: SlackChannelConfig,
  ctx: {
    readonly defaultAuth: SessionAuthContext | null;
    readonly slack: ReturnType<typeof buildSlackBinding>["slack"];
    readonly thread: ReturnType<typeof buildSlackBinding>["thread"];
  },
  event: SlackStopEvent,
  turnState: SessionTurnState | undefined,
): Promise<SlackStopResult> {
  if (config.onStop !== undefined) {
    try {
      return (await config.onStop(ctx, event)) ?? null;
    } catch (error) {
      logError(log, "onStop handler failed", error, { channelId: event.channelId });
      return null;
    }
  }
  if (ctx.defaultAuth === null) return null;
  if (turnState?.ownerPrincipalId !== undefined) {
    return ctx.defaultAuth.principalId === turnState.ownerPrincipalId
      ? { auth: ctx.defaultAuth }
      : null;
  }
  const guarded =
    config.onAppMention !== undefined ||
    config.onDirectMessage !== undefined ||
    config.onMessage !== undefined ||
    config.onMessageEdited !== undefined ||
    config.onAnswers !== undefined;
  return guarded ? null : { auth: ctx.defaultAuth };
}

async function readLiveTurnState(
  resolveSession: ChannelResolveSession,
  token: string,
  prior?: { readonly session: Session; readonly view: SessionView },
): Promise<LiveSessionRead> {
  const session = await resolveSession(token);
  if (session === undefined) return { kind: "none" };
  const view =
    prior !== undefined && session.id === prior.session.id ? prior.view : emptySessionView();
  try {
    for await (const event of session.stream({
      follow: false,
      signal: AbortSignal.timeout(SESSION_READ_TIMEOUT_MS),
      startIndex: view.position,
    })) {
      foldReceivedEvent(view, event);
    }
  } catch (error) {
    if (SessionNotActiveError.is(error)) return { kind: "none" };
    logError(log, "failed to read session state for Slack stop", error, { sessionId: session.id });
    return { kind: "read-failed" };
  }
  const ownerOf = (turn: { readonly cause: Cause } | undefined) =>
    turn !== undefined && "deliveryId" in turn.cause
      ? view.deliveries[turn.cause.deliveryId]?.principal?.id
      : undefined;
  const active = activeTurn(view);
  const pending =
    active === undefined
      ? Object.values(view.deliveries).findLast((entry) => entry.status === "admitted")
      : undefined;
  const latest =
    view.session.latestTurnId === undefined ? undefined : view.turns[view.session.latestTurnId];
  const state: SessionTurnState =
    active !== undefined
      ? { activeTurnId: active.turnId, ownerPrincipalId: ownerOf(active), workActive: true }
      : pending !== undefined
        ? { ownerPrincipalId: pending.principal?.id, workActive: true }
        : { ownerPrincipalId: ownerOf(latest), workActive: false };
  return { kind: "ok", session, state, view };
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
