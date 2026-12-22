import { createLogger, logError } from "#context/logging.js";
import { heldWithin, STATUS_HOLD_MS } from "#channel/live-status.js";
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
export const STATUS_SUSPENDED_MAX_REFRESHES = 24;
const SESSION_STATUS_REFRESH_MS = 30 * 60_000;
const SESSION_STATUS_FAILED_BACKOFF_MS = 60_000;

/** The status eve's default renderer last set in the thread. */
export interface SlackThreadStatus {
  readonly atMs: number;
  readonly text: string;
  readonly defaultText?: string;
  readonly paused?: true;
  readonly runId?: string | null;
  readonly held?: true;
  readonly cleared?: true;
}

export interface StatusSpec {
  readonly text: string | null;
  readonly session?: SlackSessionStatus | null;
  readonly force?: boolean;
  readonly defaultText?: string | null;
  readonly paused?: true;
}

interface StatusInput {
  readonly channel: SlackEventContext;
  readonly phase: SlackStatusPhase;
  readonly turnId: string;
  readonly view: SessionView;
}

export interface StatusTurn {
  readonly turnId: string;
  readonly view: SessionView;
}

interface PendingStatus {
  readonly isRefresh?: true;
  readonly rawSpec?: () => { readonly text: string | null; readonly force?: boolean };
  readonly runId?: string | null;
  defaultText?: string | null;
  next: () => StatusSpec | null;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

type StatusTimer = ReturnType<typeof setTimeout>;

interface StatusQueue {
  closed: boolean;
  held: { readonly entry: PendingStatus; readonly timer: StatusTimer } | undefined;
  inFlight: Promise<void> | undefined;
  keepaliveSession: "processing" | null | undefined;
  keepaliveTimer: ReturnType<typeof setTimeout> | undefined;
  lastActivityAtMs: number | undefined;
  pending: PendingStatus | undefined;
  renew: ((text: string | null) => SlackStatus | undefined) | undefined;
}

const statusQueues = new WeakMap<SlackChannelState, StatusQueue>();

function statusQueueFor(state: SlackChannelState): StatusQueue {
  let queue = statusQueues.get(state);
  if (queue === undefined) {
    queue = {
      closed: false,
      held: undefined,
      inFlight: undefined,
      keepaliveSession: undefined,
      keepaliveTimer: undefined,
      lastActivityAtMs: undefined,
      pending: undefined,
      renew: undefined,
    };
    statusQueues.set(state, queue);
  }
  return queue;
}

export function threadDefaultText(channel: SlackEventContext): string | null {
  const current = channel.state.threadStatus;
  if (current == null) return null;
  return current.defaultText ?? (current.text.length > 0 ? current.text : null);
}

function isOpenSession(status: string | undefined): status is "processing" | "suspended" {
  return status === "processing" || status === "suspended";
}

function defaultSlackStatus(ctx: SlackStatusContext, text: string | null): SlackStatus {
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
  input: StatusInput,
  defaultText: string | null,
): SlackStatus | undefined {
  if (resolve === undefined) return undefined;
  if (input.phase === "working") {
    statusQueueFor(input.channel.state).renew = (text) => resolveSlackStatus(resolve, input, text);
  }
  const ctx: SlackStatusContext = {
    audience: normalizeChannelAudience(input.channel.state.audience),
    codeChannel: isCodeChannel(input.channel),
    phase: input.phase,
    quiet: input.channel.state.quietStatus === true,
    turnId: input.turnId,
    view: input.view,
  };
  const fallback = (nextCtx: SlackStatusContext) => defaultSlackStatus(nextCtx, defaultText);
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
    releaseHeldStatus(queue);
  }
}

function armStatusKeepalive(channel: SlackEventContext): void {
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
    const session =
      queue.keepaliveSession !== undefined
        ? queue.keepaliveSession
        : channel.state.agentSessionStatus?.status === "processing"
          ? "processing"
          : null;
    const defaultText = active.defaultText ?? active.text;
    startPump(channel, queue, {
      next: () => ({
        ...(queue.renew?.(defaultText) ?? {
          session,
          text: active.text,
        }),
        defaultText,
        force: true,
        ...(active.paused && { paused: true }),
      }),
      reject: () => undefined,
      resolve: () => undefined,
    });
  }, STATUS_KEEPALIVE_INTERVAL_MS);
  timer.unref?.();
  queue.keepaliveTimer = timer;
}

export function touchStatusActivity(channel: SlackEventContext, atMs: number = Date.now()): void {
  if (channel.state.quietStatus === true) return;
  statusQueueFor(channel.state).lastActivityAtMs = atMs;
}

export function lastStatusActivityAtMs(channel: SlackEventContext): number | undefined {
  const queuedAt = statusQueues.get(channel.state)?.lastActivityAtMs;
  const shownAt = channel.state.threadStatus?.atMs;
  if (queuedAt === undefined) return shownAt;
  if (shownAt === undefined) return queuedAt;
  return Math.max(queuedAt, shownAt);
}

function releaseHeldStatus(queue: StatusQueue): void {
  if (queue.held !== undefined) clearTimeout(queue.held.timer);
  queue.held = undefined;
}

function holdStatus(
  channel: SlackEventContext,
  queue: StatusQueue,
  entry: PendingStatus,
  holdMs: number,
): void {
  releaseHeldStatus(queue);
  if (queue.closed) return;
  const timer = setTimeout(() => {
    queue.held = undefined;
    if (queue.inFlight === undefined) startPump(channel, queue, entry);
    else queue.pending ??= entry;
  }, holdMs);
  timer.unref?.();
  queue.held = { entry, timer };
}

function remainingHoldMs(
  channel: SlackEventContext,
  runId: string | null | undefined,
  now: number,
): number {
  const shown = channel.state.threadStatus;
  if (runId === undefined || shown?.runId === undefined) return 0;
  if (runId !== null && shown.runId === runId) return 0;
  return !shown.paused && heldWithin(shown.atMs, now) ? shown.atMs + STATUS_HOLD_MS - now : 0;
}

function dropPendingStatus(channel: SlackEventContext): void {
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) releaseHeldStatus(queue);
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
          if (spec !== null) {
            const rawText =
              spec.defaultText !== undefined
                ? spec.defaultText
                : current.defaultText === undefined
                  ? (current.rawSpec?.().text ?? spec.text)
                  : current.defaultText;
            const options = {
              defaultText: rawText,
              force: spec.force,
              ...(spec.paused && { paused: true as const }),
              runId: current.runId,
            };
            const holdMs =
              spec.session === undefined
                ? await writeStatus(channel, spec.text ?? "", options)
                : await writeResolvedStatus(
                    channel,
                    { session: spec.session, text: spec.text },
                    options,
                  );
            if (holdMs > 0 && queue.pending === undefined) {
              holdStatus(channel, queue, current, holdMs);
            }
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
      if (!queue.closed && queue.pending === undefined && queue.keepaliveTimer === undefined) {
        armStatusKeepalive(channel);
      }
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
  next: () => StatusSpec | null,
  options?: {
    readonly bumpActivity?: boolean;
    readonly defaultText?: string | null;
    readonly isRefresh?: true;
    readonly rawSpec?: () => { readonly text: string | null; readonly force?: boolean };
    readonly runId?: string | null;
  },
): void {
  const { channel } = ctx;
  const queue = statusQueueFor(channel.state);
  if (options?.bumpActivity !== false && channel.state.quietStatus !== true) {
    queue.lastActivityAtMs = Date.now();
  }
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const done = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  ctx.waitUntil(done);
  const entry: PendingStatus = {
    ...(options?.defaultText !== undefined && { defaultText: options.defaultText }),
    ...(options?.isRefresh && { isRefresh: true as const }),
    ...(options?.rawSpec !== undefined && { rawSpec: options.rawSpec }),
    ...(options?.runId !== undefined && { runId: options.runId }),
    next,
    resolve,
    reject,
  };
  releaseHeldStatus(queue);
  if (queue.inFlight === undefined) {
    startPump(channel, queue, entry);
    return;
  }
  queue.pending?.resolve();
  queue.pending = entry;
}

function heldRefresh(channel: SlackEventContext): { readonly runId?: null } {
  return channel.state.threadStatus?.held === true ? { runId: null } : {};
}

export function refreshStatusBehindTurn(
  ctx: ChannelEventContext<SlackEventContext>,
  resolve: SlackStatusChain,
  turnId: string,
): void {
  const { channel, view } = ctx;
  const queue = statusQueueFor(channel.state);
  const makeRefresh = (pending?: PendingStatus) => () => {
    const raw = pending?.rawSpec?.();
    const baseText = raw === undefined ? threadDefaultText(channel) : raw.text;
    const resolved = resolveSlackStatus(
      resolve,
      { channel, phase: "working", turnId, view },
      baseText,
    );
    if (resolved === undefined) return null;
    const nextSpec: StatusSpec = {
      ...resolved,
      ...(baseText !== null && { defaultText: baseText }),
      ...(raw?.force !== undefined && { force: raw.force }),
    };
    if (raw === undefined && !statusNeedsWrite(channel, resolved)) return null;
    return nextSpec;
  };
  const pending = queue.pending ?? queue.held?.entry;
  if (pending !== undefined) {
    pending.next = makeRefresh(pending.isRefresh ? undefined : pending);
    if (queue.held?.entry !== pending) return;
    const session = pending.next()?.session ?? null;
    if (sessionTransitionNeeded(channel, session, Date.now()) === null) return;
    releaseHeldStatus(queue);
    if (queue.inFlight === undefined) startPump(channel, queue, pending);
    else queue.pending = pending;
    return;
  }
  if (queue.inFlight !== undefined) {
    showStatusBehindTurn(ctx, makeRefresh(undefined), {
      bumpActivity: false,
      isRefresh: true,
      ...heldRefresh(channel),
    });
    return;
  }
  const baseText = threadDefaultText(channel);
  const resolved = resolveSlackStatus(
    resolve,
    { channel, phase: "working", turnId, view },
    baseText,
  );
  if (resolved !== undefined && statusNeedsWrite(channel, resolved)) {
    showStatusBehindTurn(ctx, () => resolved, {
      bumpActivity: false,
      defaultText: baseText,
      ...heldRefresh(channel),
    });
  }
}

export async function showStatus(
  channel: SlackEventContext,
  text: string,
  options?: { readonly force?: boolean },
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  await writeStatus(channel, text, { defaultText: text, force: options?.force });
}

export async function showResolvedStatus(
  channel: SlackEventContext,
  resolved: SlackStatus,
  options?: { readonly defaultText?: string | null; readonly force?: boolean },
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

function isSessionBackedOff(channel: SlackEventContext, now: number): boolean {
  const session = channel.state.agentSessionStatus;
  return (
    session?.failedAtMs !== undefined &&
    isFresh(session.failedAtMs, now, SESSION_STATUS_FAILED_BACKOFF_MS)
  );
}

function needsSessionProcessing(channel: SlackEventContext, now: number): boolean {
  if (!isCodeChannel(channel) && (!channel.slack?.channelId || !channel.slack.threadTs)) {
    return false;
  }
  const session = channel.state.agentSessionStatus;
  if (session?.status === "unsupported") return false;
  if (isSessionBackedOff(channel, now)) return false;
  return !isSessionProcessingFresh(channel.state, now);
}

function sessionTransitionNeeded(
  channel: SlackEventContext,
  target: SlackSessionStatus | null,
  now: number,
): SlackSessionStatus | null {
  const current = channel.state.agentSessionStatus?.status;
  if (target === "processing") {
    return needsSessionProcessing(channel, now) ? "processing" : null;
  }
  if (isSessionBackedOff(channel, now)) return null;
  if (target === "suspended") {
    return current === "processing" ? "suspended" : null;
  }
  if (target === "active") {
    return isOpenSession(current) ? "active" : null;
  }
  return null;
}

function normalizedTypingText(text: string | null): string | null {
  return text !== null && text.length > 0 ? truncateTypingStatus(text) : null;
}

interface StatusWritePlan {
  readonly clearsTyping: boolean;
  readonly needsTyping: boolean;
  readonly sessionTransition: SlackSessionStatus | null;
  readonly status: string | null;
}

function planStatusWrite(
  channel: SlackEventContext,
  resolved: SlackStatus,
  now: number,
  force = false,
): StatusWritePlan {
  const sessionTransition = sessionTransitionNeeded(channel, resolved.session, now);
  if (isCodeChannel(channel)) {
    return { clearsTyping: false, needsTyping: false, sessionTransition, status: null };
  }
  const status = normalizedTypingText(resolved.text);
  const current = channel.state.threadStatus;
  const showing =
    status !== null &&
    current?.paused !== true &&
    current?.text === status &&
    isFresh(current.atMs, now, STATUS_REFRESH_MS);
  return {
    clearsTyping: status === null && current != null && current.atMs > 0,
    needsTyping: status !== null && (!showing || force),
    sessionTransition,
    status,
  };
}

export function statusNeedsWrite(
  channel: SlackEventContext,
  resolved: SlackStatus,
  now: number = Date.now(),
): boolean {
  const plan = planStatusWrite(channel, resolved, now);
  return plan.needsTyping || plan.clearsTyping || plan.sessionTransition !== null;
}

async function updateSessionStatus(
  channel: SlackEventContext,
  status: SlackSessionStatus,
  now: number,
): Promise<void> {
  const result = await setSlackSessionStatus(channel.slack, status, sessionTeamId(channel));
  if (result === "ok") {
    channel.state.agentSessionStatus = status === "active" ? null : { atMs: now, status };
  } else if (result === "unsupported") {
    channel.state.agentSessionStatus = { atMs: now, status: "unsupported" };
  } else if (result === "failed") {
    const previous = channel.state.agentSessionStatus;
    channel.state.agentSessionStatus = isOpenSession(previous?.status)
      ? { ...previous, failedAtMs: now }
      : { atMs: now, failedAtMs: now, status: "failed" };
  }
}

async function writeStatus(
  channel: SlackEventContext,
  text: string,
  options?: {
    readonly defaultText?: string | null;
    readonly force?: boolean;
    readonly keepalive?: boolean;
    readonly paused?: true;
    readonly runId?: string | null;
  },
): Promise<number> {
  if (channel.state.quietStatus === true) return 0;
  return await writeResolvedStatus(channel, { session: "processing", text }, options);
}

async function writeResolvedStatus(
  channel: SlackEventContext,
  resolved: SlackStatus,
  options?: {
    readonly defaultText?: string | null;
    readonly force?: boolean;
    readonly keepalive?: boolean;
    readonly paused?: true;
    readonly runId?: string | null;
  },
): Promise<number> {
  const now = Date.now();
  const queue = statusQueueFor(channel.state);
  queue.keepaliveSession = resolved.session === "processing" ? "processing" : null;
  const rawText = options?.defaultText ?? undefined;
  const planned = planStatusWrite(channel, resolved, now, options?.force === true);
  const holdMs =
    planned.needsTyping && options?.force !== true
      ? remainingHoldMs(channel, options?.runId, now)
      : 0;
  const plan = holdMs > 0 ? { ...planned, needsTyping: false } : planned;
  if (!plan.needsTyping && !plan.clearsTyping) {
    if (!isCodeChannel(channel) && rawText !== undefined && rawText !== null) {
      const current = channel.state.threadStatus;
      channel.state.threadStatus = current
        ? { ...current, defaultText: rawText, ...(holdMs > 0 && { held: true as const }) }
        : { atMs: 0, defaultText: rawText, text: "" };
    }
    if (plan.sessionTransition !== null) {
      await updateSessionStatus(channel, plan.sessionTransition, now);
    }
    return holdMs;
  }

  const tasks: Promise<void>[] = [];
  if (plan.sessionTransition !== null) {
    tasks.push(updateSessionStatus(channel, plan.sessionTransition, now));
  }
  if (plan.needsTyping && plan.status !== null) {
    const status = plan.status;
    queue.lastActivityAtMs = now;
    stopStatusKeepalive(channel.state);
    const before = channel.state.threadStatus;
    tasks.push(
      channel.thread.startTyping(status).then(() => {
        const current = channel.state.threadStatus;
        channel.state.threadStatus = {
          ...(current !== before && current?.cleared && { cleared: true as const }),
          atMs: now,
          ...(rawText !== undefined && rawText !== null && { defaultText: rawText }),
          ...(options?.paused && { paused: true }),
          ...(options?.runId !== undefined && { runId: options.runId }),
          text: status,
        };
      }),
    );
  } else if (plan.clearsTyping) {
    stopStatusKeepalive(channel.state);
    const preserved = rawText ?? channel.state.threadStatus?.defaultText;
    tasks.push(
      channel.thread.startTyping().then(() => {
        channel.state.threadStatus =
          preserved !== undefined && preserved !== null
            ? { atMs: 0, defaultText: preserved, text: "" }
            : null;
      }),
    );
  }
  const results = await Promise.allSettled(tasks);
  const failed = results.find((entry) => entry.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  if (plan.needsTyping && options?.keepalive !== false) {
    armStatusKeepalive(channel);
  }
  return 0;
}

export function hasActiveStatus(state: SlackChannelState): boolean {
  if (state.quietStatus === true || state.codeChannel === true) return false;
  const current = state.threadStatus;
  return current != null && current.atMs > 0 && current.text.length > 0;
}

export async function refreshActiveStatus(
  channel: SlackEventContext,
  resolve?: SlackStatusChain,
  turn?: StatusTurn,
): Promise<boolean> {
  if (isCodeChannel(channel) || !hasActiveStatus(channel.state)) return false;
  const defaultText = threadDefaultText(channel);
  const resolved =
    turn === undefined
      ? undefined
      : resolveSlackStatus(resolve, { channel, phase: "working", ...turn }, defaultText);
  const options = { defaultText, force: true, keepalive: false };
  if (resolved === undefined) await writeStatus(channel, defaultText ?? "", options);
  else await writeResolvedStatus(channel, resolved, options);
  return hasActiveStatus(channel.state);
}

export function markTypingCleared(state: SlackChannelState): void {
  const current = state.threadStatus;
  if (current != null && hasActiveStatus(state)) {
    state.threadStatus = { ...current, cleared: true };
  }
}

export function isTypingCleared(state: SlackChannelState): boolean {
  return state.threadStatus?.cleared === true;
}

export function overdueStatusMs(state: SlackChannelState): number | undefined {
  const current = state.threadStatus;
  if (current?.cleared) return 0;
  return current?.held ? Math.max(0, current.atMs + STATUS_HOLD_MS - Date.now()) : undefined;
}

export async function settleStatusWrites(state: SlackChannelState): Promise<boolean> {
  const queue = statusQueues.get(state);
  if (queue?.inFlight === undefined) return false;
  while (queue.inFlight !== undefined) await queue.inFlight;
  return true;
}

export async function restoreStatus(
  channel: SlackEventContext,
  hook?: StatusTurn & { readonly resolve: SlackStatusChain },
): Promise<void> {
  await statusWritesSettled(channel);
  releaseHeldStatus(statusQueueFor(channel.state));
  if (hook !== undefined) {
    const defaultText = threadDefaultText(channel);
    const resolved = resolveSlackStatus(
      hook.resolve,
      { channel, phase: "working", turnId: hook.turnId, view: hook.view },
      defaultText,
    );
    if (resolved !== undefined) {
      await writeResolvedStatus(channel, resolved, { defaultText, force: true });
    }
    return;
  }
  const text = threadDefaultText(channel);
  if (text !== null) await writeStatus(channel, text, { defaultText: text, force: true });
}

export async function hideStatus(
  channel: SlackEventContext,
  resolved?: SlackStatus,
): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  stopStatusKeepalive(channel.state);
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) {
    queue.lastActivityAtMs = undefined;
    queue.renew = undefined;
    queue.keepaliveSession = resolved?.session === "processing" ? "processing" : null;
  }
  const current = channel.state.threadStatus;
  const preservedDefault = threadDefaultText(channel);
  const pausedText = resolved === undefined ? null : normalizedTypingText(resolved.text);
  const now = Date.now();
  if (!isCodeChannel(channel)) {
    if (pausedText !== null) {
      await channel.thread.startTyping(pausedText);
      channel.state.threadStatus = {
        atMs: now,
        ...(preservedDefault !== null && { defaultText: preservedDefault }),
        paused: true,
        text: pausedText,
      };
      armStatusKeepalive(channel);
    } else {
      if (current) channel.state.threadStatus = { ...current, atMs: 0, paused: true };
      await channel.thread.startTyping();
    }
  } else if (current) {
    channel.state.threadStatus = { ...current, atMs: 0, paused: true };
  }
  const targetSession = resolved === undefined ? "suspended" : resolved.session;
  const forceCodeSuspend =
    isCodeChannel(channel) && resolved === undefined && targetSession === "suspended";
  const transition = forceCodeSuspend
    ? "suspended"
    : sessionTransitionNeeded(channel, targetSession, now);
  if (transition !== null) {
    await updateSessionStatus(channel, transition, now);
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
  if (queue !== undefined) {
    queue.lastActivityAtMs = undefined;
    queue.renew = undefined;
    queue.keepaliveSession = undefined;
  }
  channel.state.threadStatus = null;
  const session = channel.state.agentSessionStatus;
  channel.state.agentSessionStatus = null;
  const resolved = options?.resolved;
  const clearSession =
    isOpenSession(session?.status) ||
    (isCodeChannel(channel) && (resolved === undefined || resolved.session === "active"));
  await clearSlackStatus(channel, {
    clearSession,
    clearTyping: options?.clearTyping,
    teamId: sessionTeamId(channel),
  });
}
