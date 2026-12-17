import { normalizeSessionTitle, truncateTypingStatus } from "#channels/slack/limits.js";
import {
  clearSlackStatus,
  isAgentSessionSupported,
  setSlackSessionStatus,
  type SlackSessionStatus,
} from "#channels/slack/session-status.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";
import type { ChannelEventContext } from "#definitions/authoring/channel.js";

const STATUS_REFRESH_MS = 30_000;
export const STATUS_KEEPALIVE_INTERVAL_MS = 75_000;
export const SESSION_STATUS_REFRESH_MS = 30 * 60_000;
const SESSION_STATUS_FAILED_BACKOFF_MS = 60_000;

/** The status eve's default renderer last set in the thread. */
export interface SlackThreadStatus {
  readonly atMs: number;
  readonly text: string;
}

interface StatusSpec {
  readonly text: string;
  readonly force?: boolean;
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

function armStatusKeepalive(channel: SlackEventContext): void {
  if (isCodeChannel(channel) || channel.state.quietStatus === true) return;
  const sessionProcessing = channel.state.agentSessionStatus?.status === "processing";
  const current = channel.state.threadStatus;
  if (!sessionProcessing && (current == null || current.atMs <= 0 || current.text.length === 0)) {
    return;
  }
  const queue = statusQueueFor(channel.state);
  if (queue.closed) return;
  if (queue.keepaliveTimer !== undefined) {
    clearTimeout(queue.keepaliveTimer);
  }
  const intervalMs = sessionProcessing ? SESSION_STATUS_REFRESH_MS : STATUS_KEEPALIVE_INTERVAL_MS;
  const timer = setTimeout(() => {
    if (queue.keepaliveTimer === timer) queue.keepaliveTimer = undefined;
    if (queue.closed || channel.state.quietStatus === true || queue.inFlight !== undefined) return;
    const stillProcessing = channel.state.agentSessionStatus?.status === "processing";
    const active = channel.state.threadStatus;
    if (!stillProcessing && (active == null || active.atMs <= 0 || active.text.length === 0)) {
      return;
    }
    const text = active?.text || "Working...";
    startPump(channel, queue, {
      next: () => ({ force: true, text }),
      reject: () => undefined,
      resolve: () => undefined,
    });
  }, intervalMs);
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
          const { text, ...options } = current.next();
          await writeStatus(channel, text, options);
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

async function updateSessionStatus(
  channel: SlackEventContext,
  status: SlackSessionStatus,
  now: number,
  title?: string,
): Promise<void> {
  const normalizedTitle = title === undefined ? undefined : normalizeSessionTitle(title);
  const result = await setSlackSessionStatus(
    channel.slack,
    status,
    sessionTeamId(channel),
    normalizedTitle === undefined ? undefined : { title: normalizedTitle },
  );
  if (result === "ok") {
    channel.state.agentSessionStatus = { atMs: now, status };
    if (normalizedTitle !== undefined) {
      channel.state.agentSessionTitle = normalizedTitle;
      channel.state.pendingSessionTitle = null;
    }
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
  const status = truncateTypingStatus(text);
  const now = Date.now();
  const current = channel.state.threadStatus;
  if (isCodeChannel(channel)) {
    if (current != null && current.atMs > 0 && isSessionProcessingFresh(channel.state, now)) {
      channel.state.threadStatus = { atMs: now, text: status };
      return;
    }
    await channel.thread.startTyping(status);
    channel.state.threadStatus = { atMs: now, text: status };
    channel.state.agentSessionStatus = { atMs: now, status: "processing" };
    return;
  }

  const needsSession = needsSessionProcessing(channel, now);
  if (needsSession) {
    stopStatusKeepalive(channel.state);
    const initialTitle =
      channel.state.agentSessionTitle == null
        ? (channel.state.pendingSessionTitle ?? undefined)
        : undefined;
    await updateSessionStatus(channel, "processing", now, initialTitle);
  }

  if (channel.state.agentSessionStatus?.status === "processing") {
    channel.state.threadStatus = { atMs: now, text: status };
    if (
      (needsSession || statusQueues.get(channel.state)?.keepaliveTimer === undefined) &&
      options?.keepalive !== false
    ) {
      armStatusKeepalive(channel);
    }
    return;
  }

  const showing = current?.text === status && isFresh(current.atMs, now, STATUS_REFRESH_MS);
  const needsTyping = !showing || options?.force === true;
  if (!needsTyping) return;

  stopStatusKeepalive(channel.state);
  await channel.thread.startTyping(status);
  channel.state.threadStatus = { atMs: now, text: status };
  if (options?.keepalive !== false) {
    armStatusKeepalive(channel);
  }
}

export async function restoreStatus(channel: SlackEventContext): Promise<void> {
  await statusWritesSettled(channel);
  if (channel.state.agentSessionStatus?.status === "processing") return;
  const current = channel.state.threadStatus;
  if (current) await writeStatus(channel, current.text, { force: true });
}

export async function hideStatus(channel: SlackEventContext): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  stopStatusKeepalive(channel.state);
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  const current = channel.state.threadStatus;
  if (current) channel.state.threadStatus = { ...current, atMs: 0 };
  if (isCodeChannel(channel) || channel.state.agentSessionStatus?.status === "processing") {
    await updateSessionStatus(channel, "suspended", Date.now());
  } else if (!isAgentSessionSupported(channel.state.agentSessionStatus)) {
    await channel.thread.startTyping();
  }
}

function isCodeChannel(channel: SlackEventContext): boolean {
  return channel.slack?.codeChannel === true || channel.state.codeChannel === true;
}

export async function clearStatus(
  channel: SlackEventContext,
  options?: { readonly clearTyping?: boolean },
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  stopStatusKeepalive(channel.state);
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  channel.state.threadStatus = null;
  const session = channel.state.agentSessionStatus;
  if (isCodeChannel(channel)) {
    channel.state.agentSessionStatus = null;
    await clearSlackStatus(channel, {
      clearSession: false,
      clearTyping: options?.clearTyping,
      teamId: sessionTeamId(channel),
    });
    return;
  }
  if (session?.status === "processing" || session?.status === "suspended") {
    channel.state.agentSessionStatus = { atMs: Date.now(), status: "active" };
    await clearSlackStatus(channel, {
      clearSession: true,
      clearTyping: false,
      teamId: sessionTeamId(channel),
    });
    return;
  }
  if (session?.status === "active") return;
  channel.state.agentSessionStatus = null;
  await clearSlackStatus(channel, {
    clearSession: false,
    clearTyping: options?.clearTyping,
    teamId: sessionTeamId(channel),
  });
}
