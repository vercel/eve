import { slackSessionTargetOf } from "#channels/slack/api.js";
import { truncateTypingStatus } from "#channels/slack/limits.js";
import { setSlackSessionStatus } from "#channels/slack/session-status.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";
import type { ChannelEventContext } from "#definitions/authoring/channel.js";

const STATUS_REFRESH_MS = 30_000;
const SESSION_STATUS_REFRESH_MS = 30 * 60_000;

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
  inFlight: Promise<void> | undefined;
  lastActivityAtMs: number | undefined;
  pending: PendingStatus | undefined;
}

const statusQueues = new WeakMap<SlackChannelState, StatusQueue>();

function statusQueueFor(state: SlackChannelState): StatusQueue {
  let queue = statusQueues.get(state);
  if (queue === undefined) {
    queue = { inFlight: undefined, lastActivityAtMs: undefined, pending: undefined };
    statusQueues.set(state, queue);
  }
  return queue;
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
  return channel.state.installationTeamId ?? channel.slack.teamId;
}

function isSessionProcessingFresh(state: SlackChannelState, now: number): boolean {
  const session = state.agentSessionStatus;
  return (
    session?.status === "processing" &&
    now - session.atMs >= 0 &&
    now - session.atMs < SESSION_STATUS_REFRESH_MS
  );
}

function needsSessionProcessing(channel: SlackEventContext, now: number): boolean {
  if (!channel.slack.channelId || !channel.slack.threadTs) return false;
  const session = channel.state.agentSessionStatus;
  if (session?.status === "unsupported") return false;
  return !isSessionProcessingFresh(channel.state, now);
}

async function writeStatus(
  channel: SlackEventContext,
  text: string,
  options?: { readonly force?: boolean },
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
  const showing =
    current?.text === status && now - current.atMs >= 0 && now - current.atMs < STATUS_REFRESH_MS;
  const needsTyping = !showing || options?.force === true;
  const needsSession = needsSessionProcessing(channel, now);
  if (!needsTyping && !needsSession) return;

  const tasks: Promise<void>[] = [];
  if (needsSession) {
    tasks.push(
      setSlackSessionStatus(
        channel.slack.request,
        slackSessionTargetOf(channel.slack),
        "processing",
        { teamId: sessionTeamId(channel) },
      ).then((result) => {
        if (result === "ok") {
          channel.state.agentSessionStatus = { atMs: now, status: "processing" };
        } else if (result === "unsupported") {
          channel.state.agentSessionStatus = { atMs: now, status: "unsupported" };
        }
      }),
    );
  }
  if (needsTyping) {
    tasks.push(
      channel.thread.startTyping(status).then(() => {
        channel.state.threadStatus = { atMs: now, text: status };
      }),
    );
  }
  await Promise.all(tasks);
}

export async function restoreStatus(channel: SlackEventContext): Promise<void> {
  await statusWritesSettled(channel);
  const current = channel.state.threadStatus;
  if (current) await writeStatus(channel, current.text, { force: true });
}

export async function hideStatus(channel: SlackEventContext): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  const current = channel.state.threadStatus;
  if (current) channel.state.threadStatus = { ...current, atMs: 0 };
  const now = Date.now();
  if (isCodeChannel(channel)) {
    const result = await setSlackSessionStatus(
      channel.slack.request,
      slackSessionTargetOf(channel.slack),
      "suspended",
      { teamId: sessionTeamId(channel) },
    );
    if (result === "ok") {
      channel.state.agentSessionStatus = { atMs: now, status: "suspended" };
    }
    return;
  }
  await channel.thread.startTyping();
  if (channel.state.agentSessionStatus?.status === "processing") {
    const result = await setSlackSessionStatus(
      channel.slack.request,
      slackSessionTargetOf(channel.slack),
      "suspended",
      { teamId: sessionTeamId(channel) },
    );
    if (result === "ok") {
      channel.state.agentSessionStatus = { atMs: now, status: "suspended" };
    }
  }
}

function isCodeChannel(channel: SlackEventContext): boolean {
  return channel.slack.codeChannel;
}

export async function clearAgentSessionStatus(channel: SlackEventContext): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  channel.state.threadStatus = null;
  const session = channel.state.agentSessionStatus;
  channel.state.agentSessionStatus = null;
  if (session?.status !== "processing" && session?.status !== "suspended") return;
  await setSlackSessionStatus(
    channel.slack.request,
    slackSessionTargetOf(channel.slack),
    "active",
    {
      teamId: sessionTeamId(channel),
    },
  );
}

export async function clearStatus(channel: SlackEventContext): Promise<void> {
  await statusWritesSettled(channel, { dropPending: true });
  const queue = statusQueues.get(channel.state);
  if (queue !== undefined) queue.lastActivityAtMs = undefined;
  channel.state.threadStatus = null;
  const session = channel.state.agentSessionStatus;
  channel.state.agentSessionStatus = null;
  if (isCodeChannel(channel)) {
    await channel.thread.startTyping();
    return;
  }
  const clearSession =
    session?.status === "processing" || session?.status === "suspended"
      ? setSlackSessionStatus(
          channel.slack.request,
          slackSessionTargetOf(channel.slack),
          "active",
          {
            teamId: sessionTeamId(channel),
          },
        )
      : undefined;
  await Promise.all([channel.thread.startTyping(), clearSession]);
}
