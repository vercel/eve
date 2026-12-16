import {
  createTask as createCoreTask,
  findTask as findCoreTask,
  idleTasks as coreIdleTasks,
  isResumableTaskIdle,
  isTaskWorking,
  readTaskTable as readCoreTaskTable,
  takeTaskResults as takeCoreTaskResults,
  taskRequestKinds as coreTaskRequestKinds,
  tasksWithResults as coreTasksWithResults,
  unansweredTaskRequests,
  unsettledResponseInteractionIds,
  workingTasks as coreWorkingTasks,
  writeTaskTable as writeCoreTaskTable,
  type CoreTaskOutcome,
  type CoreTaskRecord,
  type CoreTaskRunCommand,
  type CoreTaskTable,
  type TaskCall,
  type TaskResult,
  type TaskRun,
  type TaskRunAddress,
} from "#execution/tasks/table-core.js";
import { readRunningWork } from "#execution/core/running-work.js";
import type { WorkflowToolRunCall } from "#execution/tools/workflow/messages.js";
import type { TaskCancelReason } from "#harness/session-machine/host-transitions.js";
import type { SessionStateMap } from "#harness/types.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { TaskCancelResult, TaskWaitResult } from "#protocol/task-calls.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
import type { TokenUsage } from "#shared/token-usage.js";

export type { TaskCall, TaskCancelReason, TaskResult, TaskRun, TaskRunAddress };
export { isTaskWorking, unsettledResponseInteractionIds };

export const MAX_WORKING_TASKS = 32;

export type TaskRunCommand = CoreTaskRunCommand<WorkflowToolRunCall>;

export interface TaskRunCommands {
  readonly commands: readonly TaskRunCommand[];
  readonly run: TaskRunAddress;
}

export type TaskOutcome = CoreTaskOutcome<TaskCancelReason>;

export type TaskRecord = CoreTaskRecord<TaskRunCommand>;

export type TaskTable = CoreTaskTable<TaskRecord>;

export function readTaskTable(state: SessionStateMap | undefined): TaskTable {
  return readCoreTaskTable<TaskRecord>(state);
}

export function writeTaskTable<T extends { readonly state?: SessionStateMap }>(
  session: T,
  table: TaskTable,
): T {
  return writeCoreTaskTable(session, table);
}

export function findTask(table: TaskTable, taskId: string): TaskRecord | undefined {
  return findCoreTask(table, taskId);
}

export function isActiveTaskRun(table: TaskTable, taskId: string, runId: string): boolean {
  const record = findTask(table, taskId);
  return record?.cancelled !== true && record?.run?.runId === runId;
}

export function isCancelledTaskRun(table: TaskTable, taskId: string, runId: string): boolean {
  const record = findTask(table, taskId);
  return record?.cancelled === true && record.run?.runId === runId;
}

export function workingTasks(table: TaskTable): readonly TaskRecord[] {
  return coreWorkingTasks(table);
}

export function taskRequestKinds(
  view: SessionView,
  table: TaskTable,
): ReadonlyMap<string, readonly string[]> {
  return coreTaskRequestKinds(view, table);
}

export function tasksAwaitingPerson(
  view: SessionView,
  table: TaskTable,
  excludeDeliveryIds: ReadonlySet<string> = new Set(),
): readonly TaskRecord[] {
  const responded = unsettledResponseInteractionIds(view);
  const answeredTasks = new Set(
    Object.values(view.responses).flatMap((response) => {
      const row = excludeDeliveryIds.has(response.deliveryId)
        ? view.interactions[response.interactionId]
        : undefined;
      const taskId = row === undefined ? undefined : interactionOwner(view, row).taskId;
      return taskId === undefined ? [] : [taskId];
    }),
  );
  return workingTasks(table).filter(
    (record) =>
      record.kind === "agent" &&
      !answeredTasks.has(record.id) &&
      unansweredTaskRequests(view, record.id, responded).length > 0,
  );
}

export function retireIdleResumableTasks(table: TaskTable): {
  readonly retired: readonly { readonly run: TaskRunAddress; readonly taskId: string }[];
  readonly table: TaskTable;
} {
  const retired: { readonly run: TaskRunAddress; readonly taskId: string }[] = [];
  const tasks = table.tasks.map((record) => {
    if (!isResumableTaskIdle(record)) return record;
    retired.push({ run: toRunAddress(record.run), taskId: record.id });
    const { held: _held, ...rest } = record;
    return { ...rest, cancelled: true, resumable: false };
  });
  if (retired.length === 0) return { retired, table };
  return { retired, table: { ...table, tasks } };
}

export function idleTasks(table: TaskTable): readonly TaskRecord[] {
  return coreIdleTasks(table);
}

export function isTaskAvailable(
  record: TaskRecord | undefined,
  toolName: string,
): record is TaskRecord & { readonly run: TaskRun } {
  return (
    record !== undefined &&
    record.resumable &&
    !record.cancelled &&
    record.run !== undefined &&
    record.name === toolName
  );
}

export function tasksWithResults(table: TaskTable): readonly TaskRecord[] {
  return coreTasksWithResults(table);
}

export function taskPauseWake(
  table: TaskTable,
  interrupted: boolean,
): "settled" | "interrupt" | undefined {
  if (tasksWithResults(table).length > 0 || workingTasks(table).length === 0) return "settled";
  return interrupted ? "interrupt" : undefined;
}

export function taskWaitResult(
  view: SessionView,
  table: TaskTable,
  wake: { readonly interrupted: boolean; readonly timedOut: boolean },
): TaskWaitResult | undefined {
  const settled = tasksWithResults(table).map((record) => ({
    id: record.id,
    status: record.results.at(-1)!.status,
  }));
  const kinds = taskRequestKinds(view, table);
  const allWorking = workingTasks(table);
  const awaiting = allWorking.flatMap((record) => {
    const waitingOn = kinds.get(record.id);
    return waitingOn === undefined ? [] : [{ id: record.id, waitingOn }];
  });
  const working = allWorking.filter((record) => !kinds.has(record.id)).map((record) => record.id);
  if (settled.length > 0 || allWorking.length === 0) {
    return { awaiting, settled, status: "settled", working };
  }
  if (wake.interrupted) return { awaiting, status: "interrupt", working };
  if (wake.timedOut) return { awaiting, status: "timeout", working };
  return undefined;
}

export function taskCancelResult(table: TaskTable, taskId: string): TaskCancelResult | undefined {
  const record = findTask(table, taskId);
  if (record === undefined) return undefined;
  return {
    resumable: record.resumable && record.kind !== "agent",
    status: isTaskWorking(record) ? "cancelled" : "already_finished",
    tool: record.name,
  };
}

export function liveRuns(state: SessionStateMap | undefined): readonly TaskRunAddress[] {
  const work = readRunningWork(state);
  const callRuns: TaskRunAddress[] = [];
  if (Array.isArray(work?.calls)) {
    for (const entry of work.calls) {
      if (
        isObject(entry) &&
        isObject(entry.address) &&
        isNonEmptyString(entry.address.runId) &&
        isNonEmptyString(entry.address.hookToken)
      ) {
        callRuns.push({
          hookToken: entry.address.hookToken,
          runId: entry.address.runId,
        });
      }
    }
  }
  return [...callRuns, ...liveTaskRuns(readTaskTable(state))];
}

export function liveTaskRuns(table: TaskTable): readonly TaskRunAddress[] {
  return table.tasks.flatMap((record) =>
    record.run === undefined ? [] : [toRunAddress(record.run)],
  );
}

export function createTask(
  table: TaskTable,
  input: {
    readonly callId: string;
    readonly kind: TaskRecord["kind"];
    readonly name: string;
    readonly resumable: boolean;
    readonly turnId: string;
  },
): { readonly table: TaskTable; readonly taskId: string } {
  return createCoreTask(table, input);
}

export function removeTask(table: TaskTable, taskId: string): TaskTable {
  return { ...table, tasks: table.tasks.filter((record) => record.id !== taskId) };
}

export function recordTaskRun(table: TaskTable, taskId: string, run: TaskRunAddress): TaskTable {
  return updateTask(table, taskId, (record) => ({ ...record, run: { ...run, started: false } }));
}

export function markTaskRunStarted(
  table: TaskTable,
  taskId: string,
  runId: string,
): { readonly held?: TaskRunCommands; readonly table: TaskTable } {
  const record = findTask(table, taskId);
  if (record?.run === undefined || record.run.runId !== runId || record.run.started) {
    return { table };
  }
  const run = { ...record.run, started: true };
  const next = updateTask(table, taskId, (current) => {
    const { held: _held, ...rest } = current;
    return { ...rest, run };
  });
  if (record.held === undefined) return { table: next };
  return { held: { commands: record.held, run: toRunAddress(run) }, table: next };
}

export function recordTaskCall(
  table: TaskTable,
  taskId: string,
  call: WorkflowToolRunCall,
): { readonly send?: TaskRunCommands; readonly table: TaskTable } {
  const record = findTask(table, taskId);
  if (record?.run === undefined) return { table };
  const command: TaskRunCommand = { call, kind: "call" };
  const run = record.run;
  const admitted: TaskCall = { callId: call.callId, turnId: call.turnId };
  let updated: TaskRecord = { ...record, calls: [...record.calls, admitted] };
  if (!run.started) updated = { ...updated, held: [...(record.held ?? []), command] };
  const next = { ...table, tasks: [...removeTask(table, taskId).tasks, updated] };
  if (!run.started) return { table: next };
  return { send: { commands: [command], run: toRunAddress(run) }, table: next };
}

export function settleTaskCalls(
  table: TaskTable,
  input: {
    readonly callIds: readonly string[];
    readonly outcome: TaskOutcome;
    readonly taskId: string;
  },
): { readonly settled: readonly TaskCall[]; readonly table: TaskTable } {
  const settling = new Set(input.callIds);
  const calls = findTask(table, input.taskId)?.calls ?? [];
  const settled = calls.filter((call) => settling.has(call.callId));
  if (settled.length === 0) return { settled, table };
  const { outcome } = input;
  const next = updateTask(table, input.taskId, (current) => ({
    ...current,
    calls: current.calls.filter((call) => !settling.has(call.callId)),
    results:
      outcome.status === "cancelled"
        ? current.results
        : [...current.results, { ...outcome, calls: settled }],
  }));
  return { settled, table: next };
}

export function settleRemainingTaskCalls(
  table: TaskTable,
  taskId: string,
  outcome: TaskOutcome,
): { readonly settled: readonly TaskCall[]; readonly table: TaskTable } {
  const callIds = findTask(table, taskId)?.calls.map((call) => call.callId) ?? [];
  return settleTaskCalls(table, { callIds, outcome, taskId });
}

export function recordTaskRunUsage(table: TaskTable, taskId: string, usage: TokenUsage): TaskTable {
  return updateTask(table, taskId, (record) =>
    record.run === undefined ? record : { ...record, run: { ...record.run, usage } },
  );
}

export function finishTaskRun(table: TaskTable, taskId: string, runId: string): TaskTable {
  return updateTask(table, taskId, (record) => {
    if (record.run?.runId !== runId) return record;
    const { held: _held, run: _run, ...rest } = record;
    return rest;
  });
}

export interface TaskCancellation {
  readonly send?: TaskRunCommands;
  readonly settled: readonly TaskCall[];
  readonly table: TaskTable;
}

export function cancelTask(table: TaskTable, taskId: string): TaskCancellation {
  const record = findTask(table, taskId);
  if (record === undefined) return { settled: [], table };
  if (record.resumable && record.kind !== "agent") return cancelResumableTask(table, record);
  const settled = cancelledCalls(record);
  const run = record.run;
  const next = updateTask(table, taskId, (current) => ({
    ...current,
    calls: [],
    cancelled: true,
    held: undefined,
  }));
  return run === undefined || record.cancelled
    ? { settled, table: next }
    : { send: cancelCommand(run), settled, table: next };
}

function cancelResumableTask(table: TaskTable, record: TaskRecord): TaskCancellation {
  const run = record.run;
  if (run === undefined || !isTaskWorking(record)) return { settled: [], table };
  const settled = cancelledCalls(record);
  const next = updateTask(table, record.id, (current) => {
    const idle: TaskRecord = { ...current, calls: [] };
    return run.started ? idle : { ...idle, held: [{ kind: "cancel" }] };
  });
  if (!run.started) return { settled, table: next };
  return { send: cancelCommand(run), settled, table: next };
}

function cancelCommand(run: TaskRun): TaskRunCommands {
  return { commands: [{ kind: "cancel" }], run: toRunAddress(run) };
}

export function takeTaskResults(table: TaskTable): {
  readonly taken: readonly TaskRecord[];
  readonly table: TaskTable;
} {
  return takeCoreTaskResults(table);
}

function updateTask(
  table: TaskTable,
  taskId: string,
  update: (record: TaskRecord) => TaskRecord,
): TaskTable {
  return {
    ...table,
    tasks: table.tasks.map((record) => (record.id === taskId ? update(record) : record)),
  };
}

function cancelledCalls(record: TaskRecord): readonly TaskCall[] {
  return record.run === undefined ? [] : record.calls;
}

function toRunAddress(run: TaskRun): TaskRunAddress {
  return { hookToken: run.hookToken, runId: run.runId };
}
