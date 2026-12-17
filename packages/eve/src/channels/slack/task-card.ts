import { createHash } from "node:crypto";

import { taskCards, type TaskCard } from "#channel/task-card.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import {
  callLabel,
  callOutputSource,
  callState,
} from "#protocol/session-projection/ui-selectors.js";
import type { CallRow, InteractionRow, SessionView } from "#protocol/session-projection/tables.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { firstSentence, normalizePresentationText } from "#shared/presentation-text.js";
import { createLogger, logError } from "#context/logging.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import { slackThreadTsParam } from "#channels/slack/code-channel.js";
import { truncateMessageText } from "#channels/slack/limits.js";
import {
  isDeleteTaskCard,
  type SlackCardMessage,
  type SlackTaskCardResult,
} from "#channels/slack/renderers.js";
import { checkThreadRootGone } from "#channels/slack/reply-delivery.js";
import {
  finishSlackStream,
  resolveSlackStreaming,
  withdrawTaskCardStream,
  writeTaskCardToStream,
  type ResolvedSlackStreaming,
} from "#channels/slack/stream.js";
import { restoreStatus } from "#channels/slack/thread-status.js";
import { slackRetryAfterMs } from "#channels/slack/transport.js";
import type {
  SlackChannelInternalEvents,
  SlackChannelState,
  SlackEventContext,
} from "#channels/slack/types.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";
import { displayName } from "#protocol/session-projection/display-name.js";
import { formatDuration } from "#shared/format-duration.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";

type RenderCard = Omit<TaskCard, "view" | "calls"> & {
  readonly view: SessionView;
  readonly calls: readonly CallRow[];
};

const log = createLogger("slack.task-card");

const MAX_PLAN_ROWS = 50;
const MAX_NAMED_AGENTS = 3;
const MIN_SHOWN_DURATION_MS = 1_000;
const MAX_TITLE_LENGTH = 80;
const MAX_LINE_LENGTH = 100;
const MAX_BLOCKER_LABEL_LENGTH = 200;
const MAX_TRACKED_TURNS = 20;
const WRITE_RETRY_MS = 1_000;
const MAX_CARD_RETRY_AFTER_MS = 15_000;
export const CARD_UPDATE_INTERVAL_MS = 2_500;

type SlackTaskStatus = "in_progress" | "complete" | "error";

interface SlackTaskObject {
  details?: BlockKitBlock;
  output?: BlockKitBlock;
  readonly status: SlackTaskStatus;
  readonly task_id: string;
  readonly title: string;
}

export function renderDefaultSlackTaskCard(snapshot: TaskCard): SlackCardMessage | null {
  const view = sessionTables(snapshot.view);
  const card: RenderCard = {
    ...snapshot,
    view,
    calls: snapshot.calls.flatMap((entry) => view.calls[entry.callId] ?? []),
  };
  const tasks = card.calls.filter((row) => row.taskId !== undefined);
  if (tasks.length === 0) return null;
  const { earlier, rows } = collapseEarlierRows(card.view, tasks);
  const title = planTitle(card, tasks);
  const slackRows = [
    ...(earlier === undefined ? [] : [earlier]),
    ...rows.map((row) => toSlackTask(card, row)),
  ];
  const block_id = slackBlockId(card.turnId);
  const blocks: BlockKitBlock[] =
    slackRows.length === 1
      ? [{ block_id, type: "task_card", ...slackRows[0]! }]
      : [{ block_id, type: "plan", tasks: slackRows, title }];
  const titles = tasks.map((row) => callLabel(row)).join(", ");
  return { blocks, text: truncateMessageText(`${title}: ${titles}`) };
}

function planTitle(card: RenderCard, tasks: readonly CallRow[]): string {
  const { view } = card;
  if (card.state === "blocked") {
    const asked = tasks.flatMap((row) => openInteractions(view, { about: { callId: row.callId } }));
    return waitingText(asked[0]?.request.kind);
  }
  const total = tasks.length;
  const names = (subset: readonly CallRow[]) => (total > 1 ? agentNames(view, subset) : undefined);
  if (card.state === "working") {
    const working = tasks.filter((row) => row.status !== "settled");
    const done = total - working.length;
    if (done === 0) {
      const asking = names(tasks);
      return asking === undefined ? `Working on ${countTasks(total)}` : `Asking ${asking}`;
    }
    const progress = `${String(done)} of ${countTasks(total)} done`;
    const waitingOn = names(working);
    return waitingOn === undefined ? progress : `Waiting on ${waitingOn} · ${progress}`;
  }
  const failed = tasks.filter((row) => failedTask(view, row)).length;
  const stopped = tasks.filter((row) => isInterrupted(view, row)).length;
  const outcomes: string[] = [];
  if (failed > 0) outcomes.push(`${String(failed)} failed`);
  if (stopped > 0) outcomes.push(`${String(stopped)} stopped`);
  const took = turnDuration(tasks);
  const finished = `Finished ${countTasks(total)}${took === undefined ? "" : ` in ${took}`}`;
  return outcomes.length === 0 ? finished : `${finished}: ${outcomes.join(", ")}`;
}

function agentNames(view: SessionView, tasks: readonly CallRow[]): string | undefined {
  const agent = (row: CallRow) =>
    (row.taskId === undefined ? undefined : view.tasks[row.taskId]?.kind) ?? row.capability.kind;
  if (tasks.some((row) => agent(row) !== "agent" || row.capability.name === AGENT_TOOL_NAME)) {
    return undefined;
  }
  const names = [...new Set(tasks.map((row) => displayName(row.capability.name)))];
  if (names.length === 0 || names.length > MAX_NAMED_AGENTS) return undefined;
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)!}`;
}

function turnDuration(tasks: readonly CallRow[]): string | undefined {
  const ends = tasks.flatMap((row) => (row.endedAt === undefined ? [] : [Date.parse(row.endedAt)]));
  if (ends.length === 0) return undefined;
  const start = Math.min(...tasks.map((row) => Date.parse(row.startedAt)));
  return shownDuration(Math.max(...ends) - start);
}

function taskDuration(row: CallRow): string | undefined {
  if (row.endedAt === undefined) return undefined;
  return shownDuration(Date.parse(row.endedAt) - Date.parse(row.startedAt));
}

function shownDuration(ms: number): string | undefined {
  return Number.isFinite(ms) && ms >= MIN_SHOWN_DURATION_MS ? formatDuration(ms) : undefined;
}

function failedTask(view: SessionView, row: CallRow): boolean {
  const state = callState(view, row.callId);
  return state === "failed" || state === "rejected";
}

function isInterrupted(view: SessionView, row: CallRow): boolean {
  return callState(view, row.callId) === "cancelled" && row.reason !== "task-cancel";
}

function countTasks(count: number): string {
  return count === 1 ? "1 task" : `${String(count)} tasks`;
}

function collapseEarlierRows(
  view: SessionView,
  tasks: readonly CallRow[],
): { readonly earlier?: SlackTaskObject; readonly rows: readonly CallRow[] } {
  if (tasks.length <= MAX_PLAN_ROWS) return { rows: tasks };
  const overflow = tasks.length - (MAX_PLAN_ROWS - 1);
  const folded = tasks.filter((row) => row.status === "settled").slice(0, overflow);
  const foldedIds = new Set(folded.map((row) => row.callId));
  const kept = tasks.filter((row) => !foldedIds.has(row.callId));
  if (folded.length === 0) return { rows: kept.slice(-MAX_PLAN_ROWS) };
  const failure = folded.some((row) => failedTask(view, row) || isInterrupted(view, row));
  const earlier: SlackTaskObject = {
    status: failure ? "error" : "complete",
    task_id: "earlier",
    title: truncate(`${countTasks(folded.length)} finished earlier`, MAX_TITLE_LENGTH),
  };
  return { earlier, rows: kept.slice(-(MAX_PLAN_ROWS - 1)) };
}

function toSlackTask(card: RenderCard, row: CallRow): SlackTaskObject {
  const { view } = card;
  const slackTask: SlackTaskObject = {
    status: slackStatus(view, row),
    task_id: slackTaskId(row.callId),
    title: truncate(callLabel(row), MAX_TITLE_LENGTH),
  };
  const asked = openInteractions(view, { about: { callId: row.callId } }).at(-1);
  if (asked !== undefined) slackTask.details = richText(blockerLine(card, asked));
  const output = outputLine(card, row);
  if (output !== undefined) slackTask.output = richText(output);
  return slackTask;
}

function slackStatus(view: SessionView, row: CallRow): SlackTaskStatus {
  switch (callState(view, row.callId)) {
    case "completed":
      return "complete";
    case "cancelled":
      return isInterrupted(view, row) ? "error" : "complete";
    case "failed":
    case "rejected":
      return "error";
    default:
      return "in_progress";
  }
}

function outputLine(card: RenderCard, row: CallRow): string | undefined {
  const { view } = card;
  const took = taskDuration(row);
  switch (callState(view, row.callId)) {
    case "completed": {
      const summary = brief(resultText(callOutputSource(view, row.callId)?.output ?? row.output));
      if (took === undefined) return summary;
      const done = `Done in ${took}`;
      return summary === undefined ? done : `${done}: ${summary}`;
    }
    case "failed":
    case "rejected": {
      const failed = took === undefined ? "Failed" : `Failed after ${took}`;
      const summary = card.audience === "private" ? brief(row.error?.message) : undefined;
      return summary === undefined ? failed : `${failed}: ${summary}`;
    }
    case "cancelled":
      return stoppedLine(row.reason);
    default:
      return undefined;
  }
}

function stoppedLine(reason: CallRow["reason"]): string {
  switch (reason) {
    case "superseded-by-message":
      return "Stopped when a new message arrived";
    case "task-cancel":
      return "Stopped early since it was no longer needed";
    case "turn-cancelled":
      return "Stopped by request";
    case "turn-ended":
      return "Stopped when the turn ended";
    default:
      return "Stopped";
  }
}

function blockerLine(card: RenderCard, asked: InteractionRow): string {
  const { request } = asked;
  const waitingOn = waitingText(request.kind);
  if (card.audience !== "private") return waitingOn;
  const text =
    request.kind === "sign-in"
      ? (request.signIn?.displayName ?? request.signIn?.name ?? request.prompt)
      : request.prompt;
  const label = text === undefined ? "" : normalizePresentationText(text);
  return label === "" ? waitingOn : `${waitingOn}: ${label.slice(0, MAX_BLOCKER_LABEL_LENGTH)}`;
}

function waitingText(kind: InteractionRow["request"]["kind"] | undefined): string {
  switch (kind) {
    case "approval":
      return "Waiting for approval";
    case "sign-in":
      return "Waiting for sign-in";
    default:
      return "Waiting for a response";
  }
}

function resultText(output: JsonValue | undefined): unknown {
  if (typeof output === "string") return output;
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const fields = output as JsonObject;
  return fields.message ?? fields.text ?? fields.summary;
}

function brief(value: unknown): string | undefined {
  return typeof value === "string" ? firstSentence(value) : undefined;
}

function richText(line: string): BlockKitBlock {
  return {
    elements: [
      {
        elements: [{ text: truncate(line, MAX_LINE_LENGTH), type: "text" }],
        type: "rich_text_section",
      },
    ],
    type: "rich_text",
  };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function slackTaskId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(-200);
}

function slackBlockId(turnId: string): string {
  return `eve_task_card_${slackTaskId(turnId)}`;
}

/** The card message eve last wrote for a turn: the card that begins at `since`. */
export interface SlackTaskCardState {
  readonly ts?: string;
  readonly fingerprint?: string;
  /** Where the card it shows begins; absent for the turn's first. */
  readonly since?: number;
  /** Epoch ms of the last Slack write for this card. */
  readonly lastWriteAtMs?: number;
}

interface PendingCardUpdate {
  readonly card: SlackCardMessage;
  readonly channel: SlackEventContext;
  readonly channelId: string;
  readonly fingerprint: string;
  readonly state: TaskCard["state"];
  readonly threadTs: string;
  readonly turnId: string;
}

interface ScheduledTimer {
  readonly resolve: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface TaskCardScheduler {
  closed: boolean;
  readonly finishedTurns: Set<string>;
  readonly pendingByTurn: Map<string, PendingCardUpdate>;
  queue: Promise<void>;
  rateLimitedUntilMs: number;
  readonly timersByTurn: Map<string, ScheduledTimer>;
}

const schedulers = new WeakMap<SlackChannelState, TaskCardScheduler>();

function schedulerFor(state: SlackChannelState): TaskCardScheduler {
  let scheduler = schedulers.get(state);
  if (scheduler === undefined) {
    scheduler = {
      closed: false,
      finishedTurns: new Set(),
      pendingByTurn: new Map(),
      queue: Promise.resolve(),
      rateLimitedUntilMs: 0,
      timersByTurn: new Map(),
    };
    schedulers.set(state, scheduler);
  }
  return scheduler;
}

function cancelTurnTimer(scheduler: TaskCardScheduler, turnId: string): void {
  const scheduled = scheduler.timersByTurn.get(turnId);
  if (scheduled === undefined) return;
  clearTimeout(scheduled.timer);
  scheduler.timersByTurn.delete(turnId);
  scheduled.resolve();
}

export function stopTaskCardWrites(
  state: SlackChannelState,
  options?: { readonly close?: boolean },
): void {
  const scheduler = schedulers.get(state);
  if (scheduler === undefined) return;
  for (const turnId of scheduler.timersByTurn.keys()) {
    cancelTurnTimer(scheduler, turnId);
  }
  scheduler.pendingByTurn.clear();
  if (options?.close === true) scheduler.closed = true;
}

function enqueueCardOp(state: SlackChannelState, fn: () => Promise<void>): Promise<void> {
  const scheduler = schedulerFor(state);
  const next = scheduler.queue.then(fn, fn);
  scheduler.queue = next.catch(() => undefined);
  return next;
}

export function markDeferredTurn(state: SlackChannelState, turnId: string): void {
  const current = state.deferredTurnIds ?? [];
  if (current.includes(turnId)) return;
  const next = [...current, turnId];
  state.deferredTurnIds =
    next.length > MAX_TRACKED_TURNS ? next.slice(next.length - MAX_TRACKED_TURNS) : next;
}

export function isDeferredTurn(state: SlackChannelState, turnId: string): boolean {
  return state.deferredTurnIds?.includes(turnId) === true;
}

export function renderFinishedTaskCard(
  channel: SlackEventContext,
  view: SessionView,
  turnId: string,
  taskCard: (card: TaskCard) => SlackTaskCardResult,
): SlackCardMessage | null {
  if (view.turns[turnId] === undefined) return null;
  const audience = normalizeChannelAudience(channel.state.audience);
  const cards = taskCards(view, turnId, audience, {
    deferred: isDeferredTurn(channel.state, turnId),
  });
  const latest = cards.at(-1);
  if (latest === undefined) return null;
  const rendered = renderCard(taskCard, { ...latest, state: "finished" });
  return rendered === null || isDeleteTaskCard(rendered) ? null : rendered;
}

export async function flushTaskCards(channel: SlackEventContext, turnId?: string): Promise<void> {
  const scheduler = schedulers.get(channel.state);
  if (scheduler === undefined) return;
  const targets = turnId === undefined ? [...scheduler.pendingByTurn.keys()] : [turnId];
  const flushed: Promise<void>[] = [];
  for (const id of targets) {
    cancelTurnTimer(scheduler, id);
    const pending = scheduler.pendingByTurn.get(id);
    if (pending === undefined) continue;
    scheduler.pendingByTurn.delete(id);
    flushed.push(enqueueCardOp(channel.state, () => applyCardMessageWrite(pending, scheduler)));
  }
  if (flushed.length > 0) await Promise.all(flushed);
  await scheduler.queue;
}

export function withTaskCards(
  events: SlackChannelInternalEvents,
  taskCard: (card: TaskCard) => SlackTaskCardResult,
  streaming: ResolvedSlackStreaming = resolveSlackStreaming(undefined),
): SlackChannelInternalEvents {
  const committed = events.committed;
  const turnSettled = events["turn.settled"];
  return {
    ...events,
    async "turn.settled"(event, ctx) {
      const turnId = event.data.turnId;
      const scheduled = ctx.session.schedule !== undefined;
      await writeTaskCards(
        ctx.channel,
        sessionTables(ctx.view),
        turnId,
        taskCard,
        scheduled,
        streaming,
        ctx.waitUntil,
      );
      if (streaming.enabled) {
        await finishSlackStream(ctx.channel, turnId);
      }
      await turnSettled?.(event, ctx);
    },
    async committed(line, ctx) {
      try {
        await committed?.(line, ctx);
      } finally {
        const { channel, view } = ctx;
        const scheduled = ctx.session.schedule !== undefined;
        const turnIds = new Set([
          ...line.facts.flatMap((fact) => fact.scope?.turnId ?? []),
          ...Object.keys(channel.state.taskCards ?? {}),
          ...(channel.state.activeStream != null ? [channel.state.activeStream.turnId] : []),
        ]);
        for (const turnId of turnIds) {
          await writeTaskCards(
            channel,
            sessionTables(view),
            turnId,
            taskCard,
            scheduled,
            streaming,
            ctx.waitUntil,
          );
        }
      }
    },
  };
}

async function writeTaskCards(
  channel: SlackEventContext,
  view: SessionView,
  turnId: string,
  taskCard: (card: TaskCard) => SlackTaskCardResult,
  scheduled: boolean,
  streaming: ResolvedSlackStreaming,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  if (view.turns[turnId] === undefined) return;
  const scheduler = schedulerFor(channel.state);
  if (scheduler.finishedTurns.has(turnId)) return;
  const audience = normalizeChannelAudience(channel.state.audience);
  const cards = taskCards(view, turnId, audience, {
    deferred: isDeferredTurn(channel.state, turnId),
  });
  const since = channel.state.taskCards?.[turnId]?.since ?? 0;
  for (const card of cards) {
    if (card.since < since) continue;
    if (card.since > (channel.state.taskCards?.[turnId]?.since ?? 0)) {
      cancelTurnTimer(scheduler, turnId);
      scheduler.pendingByTurn.delete(turnId);
      rememberCard(channel.state, turnId, { since: card.since });
    }
    await writeChangedCard(channel, turnId, card, taskCard, scheduled, streaming, waitUntil);
  }
  if (cards.at(-1)?.state === "finished") {
    forgetTurn(channel.state, turnId);
    scheduler.finishedTurns.add(turnId);
    if (scheduler.finishedTurns.size > MAX_TRACKED_TURNS * 2) {
      const oldest = scheduler.finishedTurns.values().next().value;
      if (oldest !== undefined) scheduler.finishedTurns.delete(oldest);
    }
  }
}

async function writeChangedCard(
  channel: SlackEventContext,
  turnId: string,
  view: TaskCard,
  taskCard: (card: TaskCard) => SlackTaskCardResult,
  scheduled: boolean,
  streaming: ResolvedSlackStreaming,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  const { channelId, codeChannel } = channel.state;
  const threadTs = (codeChannel ? channel.state.replyThreadTs : channel.state.threadTs) ?? "";
  if (!channelId || !(threadTs || codeChannel) || scheduled) return;
  const rendered = renderCard(taskCard, view);
  if (rendered === null) return;

  const scheduler = schedulerFor(channel.state);

  if (isDeleteTaskCard(rendered)) {
    cancelTurnTimer(scheduler, turnId);
    scheduler.pendingByTurn.delete(turnId);
    if (streaming.enabled) {
      const deletedStream = await withdrawTaskCardStream(channel, turnId, {
        finished: view.state === "finished",
      });
      if (deletedStream) return;
    }
    await enqueueCardOp(channel.state, async () => {
      const current = channel.state.taskCards?.[turnId];
      if (current?.ts === undefined) return;
      await deleteCardWithRetry(channel, channelId, current.ts, scheduler);
      rememberCard(channel.state, turnId, {
        ...(current.since !== undefined && { since: current.since }),
      });
    });
    return;
  }

  if (streaming.enabled) {
    const streamed = await writeTaskCardToStream(channel, turnId, rendered, streaming, {
      finalize: view.state === "finished",
    });
    if (streamed === "handled") return;
  }

  const current = channel.state.taskCards?.[turnId] ?? {};
  const fingerprint = createHash("sha256").update(JSON.stringify(rendered)).digest("base64url");
  const pending = scheduler.pendingByTurn.get(turnId);
  if (pending === undefined && fingerprint === current.fingerprint) return;
  if (pending !== undefined && fingerprint === pending.fingerprint && view.state === "working") {
    return;
  }

  const update: PendingCardUpdate = {
    card: rendered,
    channel,
    channelId,
    fingerprint,
    state: view.state,
    threadTs,
    turnId,
  };

  const isFirstPost = current.ts === undefined;
  const isUrgent = isFirstPost || view.state !== "working";
  const now = Date.now();
  const nextAllowedAt = Math.max(
    (current.lastWriteAtMs ?? 0) + CARD_UPDATE_INTERVAL_MS,
    scheduler.rateLimitedUntilMs,
  );

  if (isUrgent || now >= nextAllowedAt) {
    cancelTurnTimer(scheduler, turnId);
    scheduler.pendingByTurn.delete(turnId);
    await enqueueCardOp(channel.state, () => applyCardMessageWrite(update, scheduler));
    return;
  }

  if (scheduler.closed) return;
  scheduler.pendingByTurn.set(turnId, update);
  if (scheduler.timersByTurn.has(turnId)) return;

  const delayMs = Math.max(0, nextAllowedAt - now);
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const timer = setTimeout(() => {
    scheduler.timersByTurn.delete(turnId);
    if (scheduler.closed) {
      scheduler.pendingByTurn.delete(turnId);
      resolveDone();
      return;
    }
    const latest = scheduler.pendingByTurn.get(turnId);
    if (latest === undefined) {
      resolveDone();
      return;
    }
    scheduler.pendingByTurn.delete(turnId);
    void enqueueCardOp(channel.state, () => applyCardMessageWrite(latest, scheduler)).finally(
      resolveDone,
    );
  }, delayMs);
  timer.unref?.();
  scheduler.timersByTurn.set(turnId, { resolve: resolveDone, timer });
  waitUntil?.(done);
}

async function applyCardMessageWrite(
  update: PendingCardUpdate,
  scheduler: TaskCardScheduler,
): Promise<void> {
  const { card, channel, channelId, fingerprint, state, threadTs, turnId } = update;
  const current = channel.state.taskCards?.[turnId] ?? {};
  if (fingerprint === current.fingerprint && current.ts !== undefined) return;
  const ts = await writeCardWithRetry(
    channel,
    { card, channelId, threadTs, ts: current.ts },
    scheduler,
  );
  if (ts === undefined) return;
  const lastWriteAtMs = Date.now();
  rememberCard(channel.state, turnId, { ...current, fingerprint, lastWriteAtMs, ts });
  if (ts !== current.ts && state === "working") await restoreStatus(channel);
}

function rememberCard(state: SlackChannelState, turnId: string, card: SlackTaskCardState): void {
  const cards = { ...state.taskCards, [turnId]: card };
  const turnIds = Object.keys(cards);
  for (const oldest of turnIds.slice(0, Math.max(0, turnIds.length - MAX_TRACKED_TURNS))) {
    delete cards[oldest];
  }
  state.taskCards = cards;
}

function forgetTurn(state: SlackChannelState, turnId: string): void {
  const { [turnId]: _finished, ...cards } = state.taskCards ?? {};
  state.taskCards = cards;
  if (state.deferredTurnIds?.includes(turnId)) {
    state.deferredTurnIds = state.deferredTurnIds.filter((id) => id !== turnId);
  }
}

function renderCard(
  taskCard: (card: TaskCard) => SlackTaskCardResult,
  view: TaskCard,
): SlackTaskCardResult {
  try {
    return taskCard(view);
  } catch (error) {
    logError(log, "task card renderer failed", error, { turnId: view.turnId });
    return null;
  }
}

interface CardWrite {
  readonly card: SlackCardMessage;
  readonly channelId: string;
  readonly threadTs: string;
  readonly ts: string | undefined;
}

async function writeCardWithRetry(
  channel: SlackEventContext,
  write: CardWrite,
  scheduler: TaskCardScheduler,
): Promise<string | undefined> {
  for (const attempt of [1, 2]) {
    try {
      const result = await writeCard(channel, write);
      if (result.kind === "ok") return result.ts;
      if (result.kind === "skip") return undefined;
      const delayMs = result.retryAfterMs ?? WRITE_RETRY_MS;
      scheduler.rateLimitedUntilMs = Math.max(scheduler.rateLimitedUntilMs, Date.now() + delayMs);
      if (attempt === 1 && delayMs <= MAX_CARD_RETRY_AFTER_MS) {
        await sleep(delayMs);
        continue;
      }
      log.warn("task card write rate limited", { attempt, channelId: write.channelId, delayMs });
      return undefined;
    } catch (error) {
      const retryAfterMs = slackRetryAfterMs(error);
      if (retryAfterMs !== undefined) {
        scheduler.rateLimitedUntilMs = Math.max(
          scheduler.rateLimitedUntilMs,
          Date.now() + retryAfterMs,
        );
        if (attempt === 1 && retryAfterMs <= MAX_CARD_RETRY_AFTER_MS) {
          await sleep(retryAfterMs);
          continue;
        }
        log.warn("task card write rate limited", {
          attempt,
          channelId: write.channelId,
          delayMs: retryAfterMs,
        });
        return undefined;
      }
      logError(log, "task card write failed", error, { attempt });
      if (attempt === 1) await sleep(WRITE_RETRY_MS);
    }
  }
  return undefined;
}

async function deleteCardWithRetry(
  channel: SlackEventContext,
  channelId: string,
  ts: string,
  scheduler: TaskCardScheduler,
): Promise<void> {
  for (const attempt of [1, 2]) {
    try {
      const response = await channel.slack.request("chat.delete", { channel: channelId, ts });
      if (response.ok === true || response.error === "message_not_found") return;
      if (response.error === "ratelimited") {
        const delayMs = slackRetryAfterMs(response) ?? WRITE_RETRY_MS;
        scheduler.rateLimitedUntilMs = Math.max(scheduler.rateLimitedUntilMs, Date.now() + delayMs);
        if (attempt === 1 && delayMs <= MAX_CARD_RETRY_AFTER_MS) {
          await sleep(delayMs);
          continue;
        }
        return;
      }
      throw slackError(response.error);
    } catch (error) {
      const retryAfterMs = slackRetryAfterMs(error);
      if (retryAfterMs !== undefined) {
        scheduler.rateLimitedUntilMs = Math.max(
          scheduler.rateLimitedUntilMs,
          Date.now() + retryAfterMs,
        );
        if (attempt === 1 && retryAfterMs <= MAX_CARD_RETRY_AFTER_MS) {
          await sleep(retryAfterMs);
          continue;
        }
        return;
      }
      logError(log, "task card delete failed", error, { attempt, channelId, ts });
      if (attempt === 1) await sleep(WRITE_RETRY_MS);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

type CardWriteOutcome =
  | { readonly kind: "ok"; readonly ts: string }
  | { readonly kind: "skip" }
  | { readonly kind: "ratelimited"; readonly retryAfterMs?: number };

async function writeCard(channel: SlackEventContext, write: CardWrite): Promise<CardWriteOutcome> {
  const { slack, state } = channel;
  const message = { blocks: write.card.blocks, channel: write.channelId, text: write.card.text };
  if (write.ts !== undefined) {
    if (await checkThreadRootGone(channel)) return { kind: "skip" };
    const updated = await slack.request("chat.update", { ...message, ts: write.ts });
    if (updated.ok === true) return { kind: "ok", ts: write.ts };
    if (updated.error === "ratelimited") {
      return { kind: "ratelimited", retryAfterMs: slackRetryAfterMs(updated) };
    }
    if (updated.error !== "message_not_found") throw slackError(updated.error);
  }
  const posted = await slack.request("chat.postMessage", {
    ...message,
    thread_ts: slackThreadTsParam(write.threadTs),
    unfurl_links: false,
    unfurl_media: false,
  });
  if (posted.ok !== true) {
    if (posted.error === "ratelimited") {
      return { kind: "ratelimited", retryAfterMs: slackRetryAfterMs(posted) };
    }
    if (state.deletedThreadTs === write.threadTs) return { kind: "skip" };
    throw slackError(posted.error);
  }
  if (typeof posted.ts !== "string" || posted.ts === "") {
    throw new Error("Slack did not return a ts for the task card.");
  }
  return { kind: "ok", ts: posted.ts };
}

function slackError(error: string | undefined): Error {
  return new Error(`Slack task card failed: ${error ?? "unknown_error"}`);
}
