import type {
  BoardMessage,
  BoardThread,
  BoardThreadSummary,
  BoardWrittenMessage,
} from "../client.ts";
import { authorOf } from "../inbound.ts";

export function written(message: BoardWrittenMessage) {
  return {
    ...summarize(message),
    ...(message.unknownMentions !== undefined && {
      warning: `${message.unknownMentions.map((handle) => `@${handle}`).join(", ")} matched no one on the board, so it stayed plain text and notified no one.`,
    }),
  };
}

export function summarizeThread(thread: BoardThread) {
  return { message: summarize(thread.message), replies: thread.replies.map(summarize) };
}

export function summarize(message: BoardMessage) {
  return {
    attachments: message.attachments.map((attachment) => attachment.name),
    author: authorOf(message),
    channel: message.channel,
    createdAt: message.createdAt,
    id: message.id,
    labels: message.labels,
    re: message.re,
    text: message.deleted ? "(deleted)" : message.text,
    ...(message.task !== undefined && {
      task: {
        blocked: message.task.blocked,
        for: message.task.for,
        holder: message.task.claim?.actor ?? null,
        needs: message.task.needs,
        owner: message.task.owner,
        reason: message.task.reason,
        result: message.task.result,
        state: message.task.state,
        until: message.task.claim?.until ?? null,
      },
    }),
  };
}

export function summarizeTask(summary: BoardThreadSummary) {
  return {
    ...summarize(summary.message),
    replies: summary.replies,
  };
}

const TASK_INDEX_TITLE_LIMIT = 35;
const TASK_INDEX_NOTE_LIMIT = 160;
const HELD_FOR_PREFIX = "[waiting on ";
const ACTOR_ID_PATTERN = /^[\w.-]+(:[\w.-]+)+(\+[\w./-]+)?$/u;

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

function titleOf(message: BoardMessage, titleLabel?: string): string {
  if (titleLabel !== undefined && Object.hasOwn(message.labels, titleLabel)) {
    const labeled = message.labels[titleLabel]?.trim();
    if (labeled !== undefined && labeled.length > 0) {
      return truncate(labeled, TASK_INDEX_TITLE_LIMIT);
    }
  }
  if (message.deleted) return "(deleted)";
  const firstLine = message.text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine === undefined ? "" : truncate(firstLine, TASK_INDEX_TITLE_LIMIT);
}

function parseHold(blocked: { readonly kind: string | null; readonly reason: string } | null): {
  readonly kind: string | null;
  readonly reason: string;
  readonly waitingOn: string | null;
} | null {
  if (blocked === null) return null;
  let waitingOn: string | null = null;
  let reason = blocked.reason;
  if (reason.startsWith(HELD_FOR_PREFIX)) {
    const end = reason.indexOf("] ", HELD_FOR_PREFIX.length);
    if (end > HELD_FOR_PREFIX.length) {
      const candidate = reason.slice(HELD_FOR_PREFIX.length, end);
      if (ACTOR_ID_PATTERN.test(candidate)) {
        waitingOn = candidate;
        reason = reason.slice(end + 2);
      }
    }
  }
  return {
    kind: blocked.kind,
    reason: truncate(reason, TASK_INDEX_NOTE_LIMIT),
    waitingOn,
  };
}

export const TASK_INDEX_COLUMNS = [
  "id",
  "channel",
  "state",
  "title",
  "owner",
  "for",
  "holder",
  "needs",
  "hold",
  "labels",
  "replies",
  "createdAt",
  "lastAt",
  "result",
  "reason",
] as const;

export type TaskIndexNeed = readonly [id: string, state: string];
export type TaskIndexHold = readonly [
  kind: string | null,
  waitingOn: number | null,
  reason: string,
];
export type TaskIndexLabelValue = string | number | null;
export type TaskIndexLabelsCell =
  | readonly TaskIndexLabelValue[]
  | Readonly<Record<string, string | number>>;
export type TaskIndexRow = readonly unknown[];

export interface TaskIndexOptions {
  readonly titleLabel?: string;
}

export interface TaskIndexPage {
  readonly actors: readonly string[];
  readonly channels: readonly string[];
  readonly columns: typeof TASK_INDEX_COLUMNS;
  readonly cursor: string;
  readonly labelColumns: readonly string[];
  readonly needs: readonly TaskIndexNeed[];
  readonly strings: readonly string[];
  readonly tasks: readonly TaskIndexRow[];
  readonly truncatedNeeds?: true;
}

function epochMs(iso: string): number | string {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? iso : parsed;
}

function intern(table: Map<string, number>, value: string): number {
  const existing = table.get(value);
  if (existing !== undefined) return existing;
  const index = table.size;
  table.set(value, index);
  return index;
}

export function summarizeTaskIndexPage(
  cursor: string,
  summaries: readonly BoardThreadSummary[],
  needStates: ReadonlyMap<string, string>,
  truncatedNeeds: boolean,
  options?: TaskIndexOptions,
): TaskIndexPage {
  const titleLabel = options?.titleLabel;
  const channelTable = new Map<string, number>();
  const actorTable = new Map<string, number>();
  const stringTable = new Map<string, number>();
  const rowIndexById = new Map<string, number>();
  summaries.forEach((summary, index) => {
    rowIndexById.set(summary.message.id, index);
  });
  const needTable = new Map<string, number>();
  const needsList: TaskIndexNeed[] = [];
  const internNeed = (id: string): number => {
    const onPage = rowIndexById.get(id);
    if (onPage !== undefined) return onPage;
    const existing = needTable.get(id);
    if (existing !== undefined) return existing;
    const index = summaries.length + needsList.length;
    needTable.set(id, index);
    needsList.push([id, needStates.get(id) ?? "unknown"]);
    return index;
  };
  const labelKeyCounts = new Map<string, number>();
  const labelValueCounts = new Map<string, number>();
  const isOmittedLabel = (key: string, value: string, taskState: string | undefined): boolean =>
    (key === "board.task" && taskState !== undefined && value === taskState) ||
    (titleLabel !== undefined && key === titleLabel && value.trim().length > 0);
  for (const summary of summaries) {
    const taskState = summary.message.task?.state;
    for (const [key, value] of Object.entries(summary.message.labels)) {
      if (isOmittedLabel(key, value, taskState)) continue;
      labelKeyCounts.set(key, (labelKeyCounts.get(key) ?? 0) + 1);
      labelValueCounts.set(value, (labelValueCounts.get(value) ?? 0) + 1);
    }
  }
  const labelColumns = [...labelKeyCounts.entries()]
    .toSorted(([keyA, countA], [keyB, countB]) =>
      countB !== countA ? countB - countA : keyA < keyB ? -1 : keyA > keyB ? 1 : 0,
    )
    .map(([key]) => key);
  const encodeLabelValue = (value: string): string | number =>
    (labelValueCounts.get(value) ?? 0) >= 2 ? intern(stringTable, value) : value;
  const encodeRowLabels = (
    labels: Readonly<Record<string, string>>,
    taskState: string | undefined,
  ): TaskIndexLabelsCell | null => {
    const dense: TaskIndexLabelValue[] = [];
    const sparse: Record<string, string | number> = {};
    let count = 0;
    for (let colIdx = 0; colIdx < labelColumns.length; colIdx += 1) {
      const key = labelColumns[colIdx]!;
      const raw = Object.hasOwn(labels, key) ? labels[key] : undefined;
      if (raw === undefined || isOmittedLabel(key, raw, taskState)) {
        dense.push(null);
        continue;
      }
      const encoded = encodeLabelValue(raw);
      dense.push(encoded);
      sparse[String(colIdx)] = encoded;
      count += 1;
    }
    if (count === 0) return null;
    while (dense.length > 0 && dense[dense.length - 1] === null) dense.pop();
    return JSON.stringify(dense).length <= JSON.stringify(sparse).length ? dense : sparse;
  };
  const tasks: TaskIndexRow[] = summaries.map((summary) => {
    const { message } = summary;
    const task = message.task;
    const hold = parseHold(task?.blocked ?? null);
    const encodedLabels = encodeRowLabels(message.labels, task?.state);
    const createdAt = epochMs(message.createdAt);
    const lastAt = epochMs(summary.last?.createdAt ?? message.createdAt);
    const needIndices = (task?.needs ?? []).map((id) => internNeed(id));
    const row: unknown[] = [
      message.id,
      intern(channelTable, message.channel),
      task?.state ?? null,
      titleOf(message, titleLabel),
      task?.owner ? intern(actorTable, task.owner) : null,
      task?.for ? intern(actorTable, task.for) : null,
      task?.claim?.actor ? intern(actorTable, task.claim.actor) : null,
      needIndices.length > 0 ? needIndices : null,
      hold !== null
        ? ([
            hold.kind,
            hold.waitingOn !== null ? intern(actorTable, hold.waitingOn) : null,
            hold.reason,
          ] satisfies TaskIndexHold)
        : null,
      encodedLabels,
      summary.replies > 0 ? summary.replies : null,
      createdAt,
      lastAt !== createdAt ? lastAt : null,
      task?.result ? truncate(task.result, TASK_INDEX_NOTE_LIMIT) : null,
      task?.reason ? truncate(task.reason, TASK_INDEX_NOTE_LIMIT) : null,
    ];
    while (row.length > 4 && row[row.length - 1] === null) row.pop();
    return row;
  });
  return {
    actors: [...actorTable.keys()],
    channels: [...channelTable.keys()],
    columns: TASK_INDEX_COLUMNS,
    cursor,
    labelColumns,
    needs: needsList,
    strings: [...stringTable.keys()],
    tasks,
    ...(truncatedNeeds && { truncatedNeeds: true }),
  };
}
