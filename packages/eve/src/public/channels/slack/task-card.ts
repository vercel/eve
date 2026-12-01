import { createHash } from "node:crypto";

import { taskCards, type TaskCard } from "#channel/task-card.js";
import { contextStorage } from "#context/container.js";
import { ScheduleIdKey } from "#context/keys.js";
import { createLogger, logError } from "#internal/logging.js";
import { displayName } from "#protocol/session-projection/display-name.js";
import {
  callLabel,
  callOutputSource,
  callState,
  openInteractions,
} from "#protocol/session-projection/selectors.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import type { CallRow, InteractionRow, SessionView } from "#protocol/session-projection/tables.js";
import type { SlackHandle } from "#public/channels/slack/api.js";
import type { BlockKitBlock } from "#public/channels/slack/blocks.js";
import { slackThreadTsParam } from "#public/channels/slack/code-channel.js";
import { truncateMessageText } from "#public/channels/slack/limits.js";
import type { SlackCardMessage } from "#public/channels/slack/renderers.js";
import type {
  SlackChannelInternalEvents,
  SlackChannelState,
  SlackEventContext,
} from "#public/channels/slack/slackChannel.js";
import { restoreStatus } from "#public/channels/slack/thread-status.js";
import { normalizeChannelAudience } from "#shared/channel-audience.js";
import { formatDuration } from "#shared/format-duration.js";
import type { JsonObject } from "#shared/json.js";
import { firstSentence, normalizePresentationText } from "#shared/presentation-text.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";

const log = createLogger("slack.task-card");
const MAX_PLAN_ROWS = 50;

type RenderCard = Omit<TaskCard, "view" | "calls"> & {
  readonly view: SessionView;
  readonly calls: readonly CallRow[];
};

interface SlackTaskObject {
  details?: BlockKitBlock;
  output?: BlockKitBlock;
  readonly status: "in_progress" | "complete" | "error";
  readonly task_id: string;
  readonly title: string;
}

/** The card message eve last wrote for a turn: the card that begins at `since`. */
export interface SlackTaskCardState {
  readonly ts?: string;
  readonly fingerprint?: string;
  /** Where the card it shows begins; absent for the turn's first. */
  readonly since?: number;
}

export function renderDefaultSlackTaskCard(snapshot: TaskCard): SlackCardMessage | null {
  const view = sessionTables(snapshot.view);
  const card: RenderCard = {
    ...snapshot,
    calls: snapshot.calls.flatMap((e) => view.calls[e.callId] ?? []),
    view,
  };
  const tasks = card.calls.filter((row) => row.taskId !== undefined);
  if (tasks.length === 0) return null;

  let earlier: SlackTaskObject | undefined;
  let rows = tasks;
  if (tasks.length > MAX_PLAN_ROWS) {
    const folded = tasks
      .filter((r) => r.status === "settled")
      .slice(0, tasks.length - (MAX_PLAN_ROWS - 1));
    const foldedIds = new Set(folded.map((r) => r.callId));
    const kept = tasks.filter((r) => !foldedIds.has(r.callId));
    if (folded.length === 0) {
      rows = kept.slice(-MAX_PLAN_ROWS);
    } else {
      const failure = folded.some((r) => failedTask(view, r) || isInterrupted(view, r));
      earlier = {
        status: failure ? "error" : "complete",
        task_id: "earlier",
        title: clip(`${countTasks(folded.length)} finished earlier`, 80),
      };
      rows = kept.slice(-(MAX_PLAN_ROWS - 1));
    }
  }

  const title = planTitle(card, tasks);
  const slackRows = [...(earlier ? [earlier] : []), ...rows.map((r) => toSlackTask(card, r))];
  const block_id = `eve_task_card_${slackId(card.turnId)}`;
  const blocks: BlockKitBlock[] =
    slackRows.length === 1
      ? [{ block_id, type: "task_card", ...slackRows[0]! }]
      : [{ block_id, tasks: slackRows, title, type: "plan" }];
  return {
    blocks,
    text: truncateMessageText(`${title}: ${tasks.map((r) => callLabel(r)).join(", ")}`),
  };
}

export function withTaskCards(
  events: SlackChannelInternalEvents,
  taskCard: (card: TaskCard) => SlackCardMessage | null,
): SlackChannelInternalEvents {
  const committed = events.committed;
  return {
    ...events,
    async committed(line, ctx) {
      try {
        await committed?.(line, ctx);
      } finally {
        const { channel, view } = ctx;
        const tables = sessionTables(view);
        const turnIds = new Set([
          ...line.facts.flatMap((f) => f.scope?.turnId ?? []),
          ...Object.keys(channel.state.taskCards ?? {}),
        ]);
        for (const turnId of turnIds) {
          if (tables.turns[turnId] === undefined) continue;
          const cards = taskCards(tables, turnId, normalizeChannelAudience(channel.state.audience));
          const since = channel.state.taskCards?.[turnId]?.since ?? 0;
          for (const card of cards) {
            if (card.since < since) continue;
            if (card.since > (channel.state.taskCards?.[turnId]?.since ?? 0)) {
              rememberCard(channel.state, turnId, { since: card.since });
            }
            await writeChangedCard(channel, turnId, card, taskCard);
          }
          if (cards.at(-1)?.state === "finished") {
            const { [turnId]: _, ...rest } = channel.state.taskCards ?? {};
            channel.state.taskCards = rest;
          }
        }
      }
    },
  };
}

function planTitle(card: RenderCard, tasks: readonly CallRow[]): string {
  const { view } = card;
  if (card.state === "blocked") {
    const asked = tasks.flatMap((r) => openInteractions(view, { about: { callId: r.callId } }));
    return waitingText(asked[0]?.request.kind);
  }
  const total = tasks.length;
  const names = (subset: readonly CallRow[]) => {
    if (total <= 1) return undefined;
    const isAgent = (r: CallRow) =>
      ((r.taskId ? view.tasks[r.taskId]?.kind : undefined) ?? r.capability.kind) === "agent" &&
      r.capability.name !== AGENT_TOOL_NAME;
    if (subset.some((r) => !isAgent(r))) return undefined;
    const uniq = [...new Set(subset.map((r) => displayName(r.capability.name)))];
    if (uniq.length === 0 || uniq.length > 3) return undefined;
    return uniq.length <= 2
      ? uniq.join(" and ")
      : `${uniq.slice(0, -1).join(", ")}, and ${uniq.at(-1)!}`;
  };
  if (card.state === "working") {
    const working = tasks.filter((r) => r.status !== "settled");
    const done = total - working.length;
    if (done === 0) {
      const asking = names(tasks);
      return asking ? `Asking ${asking}` : `Working on ${countTasks(total)}`;
    }
    const waitingOn = names(working);
    const progress = `${done} of ${countTasks(total)} done`;
    return waitingOn ? `Waiting on ${waitingOn} · ${progress}` : progress;
  }
  const failed = tasks.filter((r) => failedTask(view, r)).length;
  const stopped = tasks.filter((r) => isInterrupted(view, r)).length;
  const outcomes = [
    ...(failed ? [`${failed} failed`] : []),
    ...(stopped ? [`${stopped} stopped`] : []),
  ];
  const ends = tasks.flatMap((r) => (r.endedAt ? [Date.parse(r.endedAt)] : []));
  const took = ends.length
    ? shownDuration(Math.max(...ends) - Math.min(...tasks.map((r) => Date.parse(r.startedAt))))
    : undefined;
  const finished = `Finished ${countTasks(total)}${took ? ` in ${took}` : ""}`;
  return outcomes.length ? `${finished}: ${outcomes.join(", ")}` : finished;
}

function toSlackTask(card: RenderCard, row: CallRow): SlackTaskObject {
  const { view } = card;
  const state = callState(view, row.callId);
  const status: SlackTaskObject["status"] =
    state === "completed"
      ? "complete"
      : state === "cancelled"
        ? isInterrupted(view, row)
          ? "error"
          : "complete"
        : state === "failed" || state === "rejected"
          ? "error"
          : "in_progress";
  const task: SlackTaskObject = {
    status,
    task_id: slackId(row.callId),
    title: clip(callLabel(row), 80),
  };
  const asked = openInteractions(view, { about: { callId: row.callId } }).at(-1);
  if (asked) {
    const waitingOn = waitingText(asked.request.kind);
    const raw =
      card.audience !== "private"
        ? ""
        : normalizePresentationText(
            (asked.request.kind === "sign-in"
              ? (asked.request.signIn?.displayName ??
                asked.request.signIn?.name ??
                asked.request.prompt)
              : asked.request.prompt) ?? "",
          );
    task.details = richText(raw ? `${waitingOn}: ${raw.slice(0, 200)}` : waitingOn);
  }
  const output = outputLine(card, row, state);
  if (output) task.output = richText(output);
  return task;
}

function outputLine(
  card: RenderCard,
  row: CallRow,
  state: ReturnType<typeof callState>,
): string | undefined {
  const took = row.endedAt
    ? shownDuration(Date.parse(row.endedAt) - Date.parse(row.startedAt))
    : undefined;
  if (state === "completed") {
    const raw = callOutputSource(card.view, row.callId)?.output ?? row.output;
    const text =
      typeof raw === "string"
        ? raw
        : raw && typeof raw === "object" && !Array.isArray(raw)
          ? ((raw as JsonObject).message ?? (raw as JsonObject).text ?? (raw as JsonObject).summary)
          : undefined;
    const summary = typeof text === "string" ? firstSentence(text) : undefined;
    return took ? (summary ? `Done in ${took}: ${summary}` : `Done in ${took}`) : summary;
  }
  if (state === "failed" || state === "rejected") {
    const failed = took ? `Failed after ${took}` : "Failed";
    const summary =
      card.audience === "private" && typeof row.error?.message === "string"
        ? firstSentence(row.error.message)
        : undefined;
    return summary ? `${failed}: ${summary}` : failed;
  }
  if (state === "cancelled") {
    if (row.reason === "task-cancel") return "Stopped early since it was no longer needed";
    if (row.reason === "turn-cancelled") return "Stopped by request";
    if (row.reason === "turn-ended") return "Stopped when the turn ended";
    return "Stopped";
  }
  return undefined;
}

async function writeChangedCard(
  channel: SlackEventContext,
  turnId: string,
  view: TaskCard,
  taskCard: (card: TaskCard) => SlackCardMessage | null,
): Promise<void> {
  const { channelId, codeChannel } = channel.state;
  const threadTs = (codeChannel ? channel.state.replyThreadTs : channel.state.threadTs) ?? "";
  if (
    !channelId ||
    !(threadTs || codeChannel) ||
    contextStorage.getStore()?.get(ScheduleIdKey) !== undefined
  )
    return;
  let card: SlackCardMessage | null;
  try {
    card = taskCard(view);
  } catch (error) {
    logError(log, "task card renderer failed", error, { turnId: view.turnId });
    return;
  }
  if (!card) return;
  const current = channel.state.taskCards?.[turnId] ?? {};
  const fingerprint = createHash("sha256").update(JSON.stringify(card)).digest("base64url");
  if (fingerprint === current.fingerprint) return;
  let ts: string | undefined;
  for (const attempt of [1, 2]) {
    try {
      ts = await writeCard(channel.slack, card, channelId, threadTs, current.ts);
      break;
    } catch (error) {
      logError(log, "task card write failed", error, { attempt });
      if (attempt === 1) await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  if (!ts) return;
  rememberCard(channel.state, turnId, { ...current, fingerprint, ts });
  if (ts !== current.ts && view.state === "working") await restoreStatus(channel);
}

async function writeCard(
  slack: SlackHandle,
  card: SlackCardMessage,
  channel: string,
  threadTs: string,
  ts: string | undefined,
): Promise<string> {
  const msg = { blocks: card.blocks, channel, text: card.text };
  if (ts !== undefined) {
    const updated = await slack.request("chat.update", { ...msg, ts });
    if (updated.ok === true) return ts;
    if (updated.error !== "message_not_found")
      throw new Error(`Slack task card failed: ${updated.error ?? "unknown_error"}`);
  }
  const posted = await slack.request("chat.postMessage", {
    ...msg,
    thread_ts: slackThreadTsParam(threadTs),
    unfurl_links: false,
    unfurl_media: false,
  });
  if (posted.ok !== true)
    throw new Error(`Slack task card failed: ${posted.error ?? "unknown_error"}`);
  if (typeof posted.ts !== "string" || !posted.ts)
    throw new Error("Slack did not return a ts for the task card.");
  return posted.ts;
}

function rememberCard(state: SlackChannelState, turnId: string, card: SlackTaskCardState): void {
  const cards = { ...state.taskCards, [turnId]: card };
  for (const oldest of Object.keys(cards).slice(0, Math.max(0, Object.keys(cards).length - 20)))
    delete cards[oldest];
  state.taskCards = cards;
}

const failedTask = (view: SessionView, row: CallRow) => {
  const s = callState(view, row.callId);
  return s === "failed" || s === "rejected";
};
const isInterrupted = (view: SessionView, row: CallRow) =>
  callState(view, row.callId) === "cancelled" && row.reason !== "task-cancel";
const countTasks = (n: number) => (n === 1 ? "1 task" : `${n} tasks`);
const shownDuration = (ms: number) =>
  Number.isFinite(ms) && ms >= 1_000 ? formatDuration(ms) : undefined;
const waitingText = (kind: InteractionRow["request"]["kind"] | undefined) =>
  kind === "approval"
    ? "Waiting for approval"
    : kind === "sign-in"
      ? "Waiting for sign-in"
      : "Waiting for a response";
const richText = (line: string): BlockKitBlock => ({
  elements: [{ elements: [{ text: clip(line, 100), type: "text" }], type: "rich_text_section" }],
  type: "rich_text",
});
const clip = (text: string, max: number) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};
const slackId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(-200);
