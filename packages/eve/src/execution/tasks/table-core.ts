import { readRunningWork, writeRunningWork } from "#execution/core/running-work.js";
import { UNREADABLE_TASK_ERROR } from "#execution/tasks/render.js";
import type { HarnessSession, SessionStateMap } from "#harness/types.js";
import { interactionOwner, openInteractions } from "#protocol/session-projection/selectors.js";
import type { InteractionRow, SessionView } from "#protocol/session-projection/tables.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

const TASK_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const EMPTY_TABLE: CoreTaskTable = { tasks: [] };

export interface TaskRunAddress {
  readonly hookToken: string;
  readonly runId: string;
}

export interface TaskRun extends TaskRunAddress {
  readonly started: boolean;
  readonly usage?: TokenUsage;
}

export interface TaskCall {
  readonly callId: string;
  readonly turnId: string;
}

export type CoreTaskRunCommand<TCall = { readonly callId: string }> =
  | { readonly kind: "cancel" }
  | { readonly call: TCall; readonly kind: "call" };

export type CoreTaskOutcome<TCancelReason = string> =
  | { readonly output: JsonValue; readonly status: "completed" }
  | { readonly error: string; readonly status: "failed" }
  | { readonly reason?: TCancelReason; readonly status: "cancelled" };

export type TaskResult = Exclude<CoreTaskOutcome, { readonly status: "cancelled" }> & {
  readonly calls?: readonly TaskCall[];
};

export interface CoreTaskRecord<TCommand = CoreTaskRunCommand> {
  readonly id: string;
  readonly kind: "agent" | "tool";
  readonly name: string;
  readonly resumable: boolean;
  readonly calls: readonly TaskCall[];
  readonly results: readonly TaskResult[];
  readonly cancelled?: boolean;
  readonly run?: TaskRun;
  readonly held?: readonly TCommand[];
}

export interface CoreTaskTable<TRecord = CoreTaskRecord> {
  readonly tasks: readonly TRecord[];
}

export function readTaskTable<TRecord extends CoreTaskRecord = CoreTaskRecord>(
  state: SessionStateMap | undefined,
): CoreTaskTable<TRecord> {
  const stored = readRunningWork(state).tasks;
  if (stored.length === 0) return EMPTY_TABLE as CoreTaskTable<TRecord>;
  const tasks: TRecord[] = [];
  for (const v of stored) {
    if (isTaskRecord(v)) tasks.push(v as TRecord);
    else if (isObject(v) && isNonEmptyString(v.id) && isNonEmptyString(v.name)) {
      tasks.push({
        calls: [],
        id: v.id,
        kind: v.kind === "agent" ? "agent" : "tool",
        name: v.name,
        results: [{ error: UNREADABLE_TASK_ERROR, status: "failed" }],
        resumable: false,
      } as CoreTaskRecord as TRecord);
    }
  }
  return { tasks };
}

export function writeTaskTable<
  T extends { readonly state?: SessionStateMap },
  TRecord extends CoreTaskRecord = CoreTaskRecord,
>(session: T, table: CoreTaskTable<TRecord>): T {
  const finished = table.tasks.filter(
    (r) => r.calls.length === 0 && r.results.length === 0 && r.run === undefined,
  );
  const tasks =
    finished.length > 100
      ? table.tasks.filter((r) => !new Set(finished.slice(0, finished.length - 100)).has(r))
      : table.tasks;
  return { ...session, state: writeRunningWork(session.state, { tasks }) };
}

export const findTask = <TRecord extends CoreTaskRecord>(
  table: CoreTaskTable<TRecord>,
  taskId: string,
): TRecord | undefined => table.tasks.find((r) => r.id === taskId);

export const isTaskWorking = (record: CoreTaskRecord): boolean => record.calls.length > 0;

export const workingTasks = <TRecord extends CoreTaskRecord>(
  table: CoreTaskTable<TRecord>,
): readonly TRecord[] => table.tasks.filter(isTaskWorking);

export const workingTaskIds = (session: HarnessSession): readonly string[] =>
  workingTasks(readTaskTable(session.state)).map((r) => r.id);

export const isResumableTaskIdle = <TRecord extends CoreTaskRecord>(
  r: TRecord,
): r is TRecord & { readonly run: TaskRun } =>
  r.resumable && !r.cancelled && r.run !== undefined && !isTaskWorking(r);

export const idleTasks = <TRecord extends CoreTaskRecord>(
  table: CoreTaskTable<TRecord>,
): readonly TRecord[] => table.tasks.filter(isResumableTaskIdle).slice(-10);

export const tasksWithResults = <TRecord extends CoreTaskRecord>(
  table: CoreTaskTable<TRecord>,
): readonly TRecord[] => table.tasks.filter((r) => r.results.length > 0);

export function takeTaskResults<TRecord extends CoreTaskRecord>(
  table: CoreTaskTable<TRecord>,
): { readonly taken: readonly TRecord[]; readonly table: CoreTaskTable<TRecord> } {
  const taken = tasksWithResults(table);
  return {
    table: {
      ...table,
      tasks: table.tasks.map((r) => (taken.includes(r) ? ({ ...r, results: [] } as TRecord) : r)),
    },
    taken,
  };
}

export function clearTaskResults<T extends { readonly state?: SessionStateMap }>(session: T): T {
  const table = readTaskTable(session.state);
  return tasksWithResults(table).length === 0
    ? session
    : writeTaskTable(session, takeTaskResults(table).table);
}

export function createTask<TRecord extends CoreTaskRecord = CoreTaskRecord>(
  table: CoreTaskTable<TRecord>,
  input: {
    readonly callId: string;
    readonly kind: CoreTaskRecord["kind"];
    readonly name: string;
    readonly resumable: boolean;
    readonly turnId: string;
  },
): { readonly table: CoreTaskTable<TRecord>; readonly taskId: string } {
  let taskId: string;
  do {
    const suffix = Array.from(
      crypto.getRandomValues(new Uint8Array(6)),
      (b) => TASK_ID_ALPHABET[b % 32],
    ).join("");
    taskId = `${input.name}-${suffix}`;
  } while (findTask(table, taskId) !== undefined);
  const record = {
    calls: [{ callId: input.callId, turnId: input.turnId }],
    id: taskId,
    kind: input.kind,
    name: input.name,
    results: [],
    resumable: input.resumable,
  } as CoreTaskRecord as TRecord;
  return { table: { ...table, tasks: [...table.tasks, record] }, taskId };
}

export const unsettledResponseInteractionIds = (view: SessionView): ReadonlySet<string> =>
  new Set(
    Object.values(view.responses)
      .filter((r) => r.status !== "settled")
      .map((r) => r.interactionId),
  );

export function unansweredTaskRequests(
  view: SessionView,
  taskId: string,
  responded: ReadonlySet<string>,
): readonly InteractionRow[] {
  return openInteractions(view, { about: { taskId } }).filter((row) => {
    const waitedId = row.request.signIn?.waitsOn;
    const waited = waitedId === undefined ? undefined : view.interactions[waitedId];
    return (
      !responded.has(row.interactionId) &&
      !(waited?.status === "open" && interactionOwner(view, waited).taskId === undefined)
    );
  });
}

export function taskRequestKinds<TRecord extends CoreTaskRecord>(
  view: SessionView,
  table: CoreTaskTable<TRecord>,
): ReadonlyMap<string, readonly string[]> {
  const responded = unsettledResponseInteractionIds(view);
  const kinds = new Map<string, readonly string[]>();
  for (const record of workingTasks(table)) {
    const unanswered = [...unansweredTaskRequests(view, record.id, responded)].sort(
      (a, b) => a.introducedAt - b.introducedAt,
    );
    if (unanswered.length > 0) {
      kinds.set(record.id, [
        ...new Set(
          unanswered.map((r) => (r.request.kind === "budget" ? "session-limit" : r.request.kind)),
        ),
      ]);
    }
  }
  return kinds;
}

const isTaskCall = (v: unknown): v is TaskCall =>
  isObject(v) && isNonEmptyString(v.callId) && typeof v.turnId === "string";

const isTaskResult = (v: unknown): v is TaskResult =>
  isObject(v) &&
  (v.calls === undefined || (Array.isArray(v.calls) && v.calls.every(isTaskCall))) &&
  ((v.status === "completed" && "output" in v) ||
    (v.status === "failed" && typeof v.error === "string"));

const isTaskRecord = (v: unknown): v is CoreTaskRecord =>
  isObject(v) &&
  isNonEmptyString(v.id) &&
  isNonEmptyString(v.name) &&
  (v.kind === "agent" || v.kind === "tool") &&
  typeof v.resumable === "boolean" &&
  Array.isArray(v.calls) &&
  v.calls.every(isTaskCall) &&
  Array.isArray(v.results) &&
  v.results.every(isTaskResult) &&
  (v.run === undefined ||
    (isObject(v.run) &&
      isNonEmptyString(v.run.runId) &&
      isNonEmptyString(v.run.hookToken) &&
      typeof v.run.started === "boolean" &&
      (v.run.usage === undefined || isObject(v.run.usage)))) &&
  (v.held === undefined ||
    (Array.isArray(v.held) &&
      v.held.every(
        (c) =>
          isObject(c) &&
          (c.kind === "cancel" ||
            (c.kind === "call" && isObject(c.call) && isNonEmptyString(c.call.callId))),
      )));
