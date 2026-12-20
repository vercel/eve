import { createLogger, logError } from "#context/logging.js";
import { truncateTypingStatus } from "#channels/slack/limits.js";
import type {
  SlackStatus,
  SlackStatusChain,
  SlackStatusContext,
  SlackStatusPhase,
} from "#channels/slack/renderers.js";
import {
  clearSlackStatus,
  setSlackSessionStatus,
  type SlackSessionStatus,
} from "#channels/slack/session-status.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";
import type { ChannelEventContext } from "#definitions/authoring/channel.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";

const log = createLogger("slack.thread-status");

const STATUS_REFRESH_MS = 30_000;
export const STATUS_KEEPALIVE_INTERVAL_MS = 75_000;
const SESSION_STATUS_REFRESH_MS = 30 * 60_000;
const SESSION_STATUS_FAILED_BACKOFF_MS = 60_000;

/** The status eve's default renderer last set in the thread. */
export interface SlackThreadStatus {
  readonly atMs: number;
  readonly text: string;
}

export interface StatusSpec {
  readonly text: string | null;
  readonly session?: SlackSessionStatus | null;
  readonly force?: boolean;
  readonly keepalive?: boolean;
}

interface PendingStatus {
  readonly next: () => StatusSpec;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface StatusQueue {
  closed: boolean;
  inFlight: Promise<void> | undefined;
  keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
  lastActivityAtMs: number | undefined;
  pending: PendingStatus | undefined;
}

const statusQueues = new WeakMap<SlackChannelState, StatusQueue>();

function statusQueueFor(state: SlackChannelState): StatusQueue {
  let queue = statusQueues.get(state);
  if (queue === undefined) {
    queue = {
      closed: false,
      inFlight: undefined,
      keepaliveTimer: undefined,
      lastActivityAtMs: undefined,
      pending: undefined,
    };
    statusQueues.set(state, queue);
  }
  return queue;
}

export function buildSlackStatusContext(input: {
  readonly channel: SlackEventContext;
  readonly phase: SlackStatusPhase;
  readonly turnId: string;
  readonly view: SessionView;
}): SlackStatusContext {
  const { channel, phase, turnId, view } = input;
  return {
    audience: normalizeChannelAudience(channel.state.audience),
    codeChannel: isCodeChannel(channel),
    phase,
    quiet: channel.state.quietStatus === true,
    turnId,
    view,
  };
}

export function defaultSlackStatus(ctx: SlackStatusContext, text: string | null): SlackStatus {
  if (ctx.phase === "settled") return { session: "active", text: null };
  if (ctx.phase === "paused") return { session: "suspended", text: null };
  if (ctx.quiet) return { session: null, text: null };
  return { session: "processing", text: ctx.codeChannel ? null : text };
}

function isValidSlackStatus(value: unknown): value is SlackStatus {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const validText = candidate.text === null || typeof candidate.text === "string";
  const validSession =
    candidate.session === null ||
    candidate.session === "active" ||
    candidate.session === "processing" ||
    candidate.session === "suspended";
  return validText && validSession;
}

export function resolveSlackStatus(
  resolve: SlackStatusChain | undefined,
  ctx: SlackStatusContext,
  defaultText: string | null,
): SlackStatus {
  const fallback = (nextCtx: SlackStatusContext) => defaultSlackStatus(nextCtx, defaultText);
  if (resolve === undefined) return fallback(ctx);
  try {
    const result = resolve(ctx, fallback);
    if (isValidSlackStatus(result)) return result;
    log.warn("status renderer returned an invalid status; falling back to eve's default", {
      phase: ctx.phase,
      turnId: ctx.turnId,
    });
    return fallback(ctx);
  } catch (error) {
    logError(log, "status renderer failed; falling back to eve's default", error, {
      phase: ctx.phase,
      turnId: ctx.turnId,
    });
    return fallback(ctx);
  }
}

export function stopStatusKeepalive(
  state: SlackChannelState,
  options?: { readonly close?: boolean },
): void {
  const queue = statusQueues.get(state);
  if (queue === undefined) return;
  if (queue.keepaliveTimer !== undefined) {
    clearTimeout(queue.keepaliveTimer);
    queue.keepaliveTimer = undefined;
  }
  if (options?.close === true) {
    queue.closed = true;
  }
}

function armStatusKeepalive(channel: SlackEventContext, session: SlackSessionStatus | null): void {
  if (isCodeChannel(channel)) return;
  const current = channel.state.threadStatus;
  if (current == null || current.atMs <= 0 || current.text.length === 0) return;
  const queue = statusQueueFor(channel.state);
  if (queue.closed) return;
  if (queue.keepaliveTimer !== undefined) {
    clearTimeout(queue.keepaliveTimer);
  }
  const timer = setTimeout(() => {
    if (queue.keepaliveTimer === timer) queue.keepaliveTimer = undefined;
    if (queue.closed || queue.inFlight !== undefined) return;
    const active = channel.state.threadStatus;
    if (active == null || active.atMs <= 0 || active.text.length === 0) return;
    startPump(channel, queue, {
      next: () => ({ force: true, session, text: active.text }),
      reject: () => undefined,
      resolve: () => undefined,
    });
  }, STATUS_KEEPALIVE_INTERVAL_MS);
  timer.unref?.();
  queue.keepaliveTimer = timer;
}

export function lastStatusActivityAtMs(channel: SlackEventContext): number | undefined {
  const queuedAt = statusQueues.get(channel.state)?.lastActivityAtMs;
  const shownAt = channel.state.threadStatus?.atMs;
  if (queuedAt === undefined) return shownAt;
  if (shownAt === undefined) return queuedAt;
  return Math.max(queuedAt, shownAt);
}

function dropPendingStatus(channel: SlackEventContext): void {
  const queue = statusQueues.get(channel.state);
  if (queue?.pending === undefined) return;
  const dropped = queue.pending;
  queue.pending = undefined;
  dropped.resolve();
}

function startPump(channel: SlackEventContext, queue: StatusQueue, initial: PendingStatus): void {
  let finished = false;
  let run: Promise<void> | undefined;
  run = (async () => {
    try {
      let current: PendingStatus | undefined = initial;
      while (current !== undefined) {
        try {
          const spec = current.next();
          if (spec.session === undefined) {
            await writeStatus(channel, spec.text ?? "", spec);
          } else {
            await writeResolvedStatus(channel, { session: spec.session, text: spec.text }, spec);
          }
          current.resolve();
        } catch (error) {
          current.reject(error);
        }
        current = queue.pending;
        queue.pending = undefined;
      }
    } finally {
      finished = true;
      if (run !== undefined && queue.inFlight === run) queue.inFlight = undefined;
    }
  })();
  if (!finished) queue.inFlight = run;
}

export async function statusWritesSettled(
  channel: SlackEventContext,
  options?: { readonly dropPending?: boolean },
): Promise<void> {
  if (options?.dropPending === true) dropPendingStatus(channel);
  const queue = statusQueues.get(channel.state);
  while (queue?.inFlight !== undefined) {
    await queue.inFlight;
    if (options?.dropPending === true) dropPendingStatus(channel);
  }
}

export function showStatusBehindTurn(
  ctx: ChannelEventContext<SlackEventContext>,
  next: () => StatusSpec,
): void {
  const { channel } = ctx;
  const queue = statusQueueFor(channel.state);
  if (channel.state.quietStatus !== true) {
    queue.lastActivityAtMs = Date.now();
  }
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const done = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  ctx.waitUntil(done);
  const entry: PendingStatus = { next, resolve, reject };
  if (queue.inFlight === undefined) {
    startPump(channel, queue, entry);
    return;
  }
  queue.pending?.resolve();
  queue.pending = entry;
}

export async function showStatus(
  channel: SlackEventContext,
  text: string,
  options?: { readonly force?: boolean },
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  await writeStatus(channel, text, options);
}

export async function showResolvedStatus(
  channel: SlackEventContext,
  resolved: SlackStatus,
  options?: { readonly force?: boolean; readonly keepalive?: boolean },
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  await writeResolvedStatus(channel, resolved, options);
}

function sessionTeamId(channel: SlackEventContext): string | undefined {
  return channel.state.installationTeamId ?? channel.slack?.teamId;
}

function isFresh(atMs: number, now: number, windowMs: number): boolean {
  return now - atMs >= 0 && now - atMs < windowMs;
}

function isSessionProcessingFresh(state: SlackChannelState, now: number): boolean {
  const session = state.agentSessionStatus;
  return session?.status === "processing" && isFresh(session.atMs, now, SESSION_STATUS_REFRESH_MS);
}

function needsSessionProcessing(channel: SlackEventContext, now: number): boolean {
  if (!channel.slack?.channelId || !channel.slack.threadTs) return false;
  const session = channel.state.agentSessionStatus;
  if (session?.status === "unsupported") return false;
  if (
    session?.failedAtMs !== undefined &&
    isFresh(session.failedAtMs, now, SESSION_STATUS_FAILED_BACKOFF_MS)
  ) {
    return false;
  }
  return !isSessionProcessingFresh(channel.state, now);
}

function sessionTransitionNeeded(
  channel: SlackEventContext,
  target: SlackSessionStatus | null,
  now: number,
): SlackSessionStatus | null {
  const current = channel.state.agentSessionStatus?.status;
  if (target === "processing") {
    return isCodeChannel(channel)
      ? isSessionProcessingFresh(channel.state, now)
        ? null
        : "processing"
      : needsSessionProcessing(channel, now)
        ? "processing"
        : null;
  }
  if (target === "suspended") {
    return current === "processing" ? "suspended" : null;
  }
  if (target === "active") {
    return current === "processing" || current === "suspended" ? "active" : null;
  }
  return null;
}

function normalizedTypingText(text: string | null): string | null {
  return text !== null && text.length > 0 ? truncateTypingStatus(text) : null;
}

export function statusNeedsWrite(
  channel: SlackEventContext,
  resolved: SlackStatus,
  now: number = Date.now(),
): boolean {
  const sessionTransition = sessionTransitionNeeded(channel, resolved.session, now);
  if (isCodeChannel(channel)) {
    return sessionTransition !== null;
  }
  if (sessionTransition !== null) return true;
  const text = normalizedTypingText(resolved.text);
  const current = channel.state.threadStatus;
  if (text !== null) {
    return !(current?.text === text && isFresh(current.atMs, now, STATUS_REFRESH_MS));
  }
  return current != null && current.atMs > 0;
}

async function updateSessionStatus(
  channel: SlackEventContext,
  status: SlackSessionStatus,
  now: number,
): Promise<void> {
  const result = await setSlackSessionStatus(channel.slack, status, sessionTeamId(channel));
  if (result === "ok") {
    channel.state.agentSessionStatus = { atMs: now, status };
  } else if (result === "unsupported") {
    channel.state.agentSessionStatus = { atMs: now, status: "unsupported" };
  } else if (result === "failed") {
    const previous = channel.state.agentSessionStatus;
    channel.state.agentSessionStatus =
      previous?.status === "processing" || previous?.status === "suspended"
        ? { ...previous, failedAtMs: now }
        : { atMs: now, failedAtMs: now, status: "failed" };
  }
}

async function writeStatus(
  channel: SlackEventContext,
  text: string,
  options?: { readonly force?: boolean; readonly keepalive?: boolean },
): Promise<void> {
  if (channel.state.quietStatus === true) return;
  await writeResolvedStatus(channel, { session: "processing", text }, options);
}

async function writeResolvedStatus(
  channel: SlackEventContext,
  resolved: SlackStatus,
  options?: { readonly force?: boolean; readonly keepalive?: boolean },
): Promise<void> {
  const status = normalizedTypingText(resolved.text);
  const now = Date.now();
  const current = channel.state.threadStatus;
  if (isCodeChannel(channel)) {
    if (resolved.session === "processing") {
      const shown = status ?? "Working...";
      if (current != null && current.atMs > 0 && isSessionProcessingFresh(channel.state, now)) {
        channel.state.threadStatus = { atMs: now, text: shown };
        return;
      }
      await channel.thread.startTyping(shown);
      channel.state.threadStatus = { atMs: now, text: shown };
      channel.state.agentSessionStatus = { atMs: now, status: "processing" };
      return;
    }
    if (
      resolved.session === "suspended" &&
      channel.state.agentSessionStatus?.status === "processing"
    ) {
      await updateSessionStatus(channel, "suspended", now);
      return;
    }
    if (
      resolved.session === "active" &&
      (channel.state.agentSessionStatus?.status === "processing" ||
        channel.state.agentSessionStatus?.status === "suspended")
    ) {
      channel.state.agentSessionStatus = null;
      await clearSlackStatus(channel, {
        clearSession: true,
        clearTyping: false,
        teamId: sessionTeamId(channel),
      });
    }
    return;
  }

  const sessionTransition = sessionTransitionNeeded(channel, resolved.session, now);
  const showing =
    status !== null && current?.text === status && isFresh(current.atMs, now, STATUS_REFRESH_MS);
  const needsTyping = status !== null && (!showing || options?.force === true);
  const clearsTyping = status === null && current != null && current.atMs > 0;
  if (!needsTyping && !clearsTyping && sessionTransition === null) return;

  const tasks: Promise<void>[] = [];
  if (sessionTransition === "processing" || sessionTransition === "suspended") {
    tasks.push(updateSessionStatus(channel, sessionTransition, now));
  } else if (sessionTransition === "active") {
    channel.state.agentSessionStatus = null;
    tasks.push(
      clearSlackStatus(channel, {
        clearSession: true,
        clearTyping: false,
        teamId: sessionTeamId(channel),
      }),
    );
  }
  if (needsTyping && status !== null) {
    stopStatusKeepalive(channel.state);
    tasks.push(
      channel.thread.startTyping(status).then(() => {
        channel.state.threadStatus = { atMs: now, text: status };
      }),
    );
  } else if (clearsTyping) {
    stopStatusKeepalive(channel.state);
    tasks.push(
      channel.thread.startTyping().then(() => {
        channel.state.threadStatus = null;
      }),
    );
  }
  await Promise.all(tasks);
  if (needsTyping && options?.keepalive !== false) {
    armStatusKeepalive(channel, resolved.session);
  }
}

export async function restoreStatus(
  channel: SlackEventContext,
  resolved?: SlackStatus,
): Promise<void> {
  await statusWritesSettled(channel);
  if (resolved !== undefined) {
    await writeResolvedStatus(channel, resolved, { force: true });
    return;
  }
  const current = channel.state.threadStatus;
  if (current) await writeStatus(channel, current.text, { force: true });
}

export async function hideStatus(
  channel: SlackEventContext,
  resolved?: SlackStatus,
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  stopStatusKeepalive(channel.state);
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  const current = channel.state.threadStatus;
  const pausedText = resolved === undefined ? null : normalizedTypingText(resolved.text);
  const now = Date.now();
  if (!isCodeChannel(channel)) {
    if (pausedText !== null) {
      await channel.thread.startTyping(pausedText);
      channel.state.threadStatus = { atMs: now, text: pausedText };
    } else {
      if (current) channel.state.threadStatus = { ...current, atMs: 0 };
      await channel.thread.startTyping();
    }
  } else if (current) {
    channel.state.threadStatus = { ...current, atMs: 0 };
  }
  const targetSession = resolved === undefined ? "suspended" : resolved.session;
  const currentSession = channel.state.agentSessionStatus?.status;
  if (
    targetSession === "suspended" &&
    (currentSession === "processing" || (isCodeChannel(channel) && resolved === undefined))
  ) {
    await updateSessionStatus(channel, "suspended", now);
    return;
  }
  if (
    targetSession === "active" &&
    (currentSession === "processing" || currentSession === "suspended")
  ) {
    channel.state.agentSessionStatus = null;
    await clearSlackStatus(channel, {
      clearSession: true,
      clearTyping: false,
      teamId: sessionTeamId(channel),
    });
    return;
  }
  if (targetSession === "processing") {
    if (isCodeChannel(channel)) {
      if (!isSessionProcessingFresh(channel.state, now)) {
        await channel.thread.startTyping("Working...");
        channel.state.agentSessionStatus = { atMs: now, status: "processing" };
      }
    } else if (needsSessionProcessing(channel, now)) {
      await updateSessionStatus(channel, "processing", now);
    }
  }
}

function isCodeChannel(channel: SlackEventContext): boolean {
  return channel.slack?.codeChannel === true || channel.state.codeChannel === true;
}

export async function clearStatus(
  channel: SlackEventContext,
  options?: { readonly clearTyping?: boolean; readonly resolved?: SlackStatus },
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  stopStatusKeepalive(channel.state);
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  channel.state.threadStatus = null;
  const session = channel.state.agentSessionStatus;
  channel.state.agentSessionStatus = null;
  const hadOpenSession = session?.status === "processing" || session?.status === "suspended";
  const resolved = options?.resolved;
  const clearSession =
    hadOpenSession ||
    (isCodeChannel(channel) && (resolved === undefined || resolved.session === "active"));
  await clearSlackStatus(channel, {
    clearSession,
    clearTyping: options?.clearTyping,
    teamId: sessionTeamId(channel),
  });
}
