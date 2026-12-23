import { createLogger, logError } from "#context/logging.js";
import {
  readDurableSession,
  replaceDurableSessionSnapshot,
  type DurableSession,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import {
  commitSessionStep,
  type PublishedSessionEvents,
  type SessionStepInput,
  type SessionStepState,
} from "#execution/publish-session-events.js";
import type { SessionStateTransition } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { stopRuns, waitedCallRuns, type RunStopTarget } from "#execution/stop-runs.js";
import {
  renderTaskReceipt,
  renderTaskSentReceipt,
  renderTooManyTasksError,
  renderUnknownTaskError,
} from "#execution/tasks/render.js";
import type { TaskRunMessage } from "#execution/tasks/session.js";
import * as T from "#execution/tasks/table.js";
import type {
  WorkflowToolRunControlMessage,
  WorkflowToolRunOutcomeMessage,
} from "#execution/tools/workflow/messages.js";
import {
  startFailureResult,
  startWorkflowToolCallRun,
  type StartWorkflowTaskInput,
} from "#execution/tools/workflow/start.js";
import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import { readHitlState } from "#harness/hitl/index.js";
import type { Transition } from "#harness/session-machine/commit.js";
import {
  endTask,
  settleTask,
  type TaskCallStart,
} from "#harness/session-machine/host-transitions.js";
import { lateTaskSpend, taskSpend } from "#harness/session-machine/runs.js";
import { finishRun } from "#harness/session-machine/transitions.js";
import { storedProjection, type SessionView } from "#harness/session-machine/view.js";
import { workflowToolRunFailureOutput } from "#hosts/workflow/tools/owner-inbox.js";
import type { SessionView as ProjectionView } from "#protocol/session-projection/tables.js";
import { isWorking, tasks as selectTasks } from "#protocol/session-projection/ui-selectors.js";
import { TOO_MANY_TASKS_CODE, UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import type { RuntimeWorkflowTaskRequest, WorkflowToolRunEntry } from "#shared/action-types.js";
import { isRunTargetGone } from "#shared/run-errors.js";
import { usageSince } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";

export type { TaskRunMessage };
export const TASK_CANCEL_REASON = "The task was cancelled.";
export const DEPLOYMENT_HANDOFF_TASK_END_REASON = "The session moved to a new deployment.";
const TURN_CANCEL_REASON = "The turn that called the tool was cancelled.";
const log = createLogger("execution.tasks");

type Decision = (view: SessionView) => Transition;
type TaskDispatchInput = StartWorkflowTaskInput & { readonly taskId: string };
type TaskRunEntry = Extract<WorkflowToolRunEntry, { readonly taskId: string }>;

export interface TaskCancellationInput {
  readonly reason: T.TaskCancelReason;
  readonly taskIds: readonly string[];
  readonly turnCalls?: boolean;
}

export async function ignoreGoneTarget(pending: Promise<unknown>): Promise<void> {
  try {
    await pending;
  } catch (error) {
    if (isRunTargetGone(error)) return;
    const status =
      typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined;
    if (status === 404 || status === 409 || status === 410) return;
    throw error;
  }
}

const workingTasks = (view: ProjectionView) => selectTasks(view, { status: "working" });
const saveTable = (state: DurableSessionState, session: DurableSession, table: T.TaskTable) =>
  replaceDurableSessionSnapshot({ session: T.writeTaskTable(session, table), state });
const runRequestIds = (session: Pick<DurableSession, "state">, runId: string) =>
  [...readHitlState(session.state).relays].filter(([, r]) => r.runId === runId).map(([id]) => id);
const toolResult = (input: TaskDispatchInput, output: string) =>
  createRuntimeToolResultFromValue({
    callId: input.task.callId,
    output,
    toolName: input.task.toolName,
  });
const taskCallStart = (input: TaskDispatchInput, record: T.TaskRecord): TaskCallStart => ({
  callId: input.task.callId,
  clearedBy: input.task.clearedBy,
  kind: record.kind,
  name: input.task.toolName,
  taskId: input.taskId,
  turnId: input.batchEvent.turnId,
});

function tooManyTasks(input: TaskDispatchInput, view: ProjectionView) {
  const running = workingTasks(view);
  if (running.length < T.MAX_WORKING_TASKS) return undefined;
  return createRuntimeToolResultFromValue({
    callId: input.task.callId,
    isError: true,
    output: {
      code: TOO_MANY_TASKS_CODE,
      message: renderTooManyTasksError(
        T.MAX_WORKING_TASKS,
        running.map((c) => c.taskId),
      ),
    },
    toolName: input.task.toolName,
  });
}

export async function startTaskRun(
  input: StartWorkflowTaskInput & { readonly entry: TaskRunEntry },
  admissionView = storedProjection(input.session.state).view,
) {
  const { entry, session, task } = input;
  const dispatch = { ...input, taskId: entry.taskId };
  const receiptText = renderTaskReceipt({
    id: entry.taskId,
    resumable: entry.entryPoint === "serve",
    tool: task.toolName,
  });
  const receipt = toolResult(
    dispatch,
    task.preview ? `${task.preview}\n${receiptText}` : receiptText,
  );
  const table = T.readTaskTable(session.state);
  const record = T.findTask(table, entry.taskId);
  if (admissionView.calls[task.callId]?.status === "settled") return { result: receipt, session };
  if (!record)
    return {
      result: startFailureResult(
        task,
        new Error(`Task dispatch record ${entry.taskId} is unavailable.`),
      ),
      session,
    };
  const overCap = tooManyTasks(dispatch, admissionView);
  if (overCap)
    return {
      refusal: "task-limit" as const,
      result: overCap,
      session: T.writeTaskTable(session, T.removeTask(table, entry.taskId)),
    };
  try {
    const address = await startWorkflowToolCallRun(input, entry);
    return {
      result: receipt,
      session: T.writeTaskTable(session, T.recordTaskRun(table, entry.taskId, address)),
      started: taskCallStart(dispatch, record),
    };
  } catch (error) {
    logError(log, "task run failed to start", error, {
      taskId: entry.taskId,
      toolName: task.toolName,
    });
    return {
      result: startFailureResult(task, error),
      session: T.writeTaskTable(session, T.removeTask(table, entry.taskId)),
    };
  }
}

export async function sendToTask(
  input: TaskDispatchInput,
  admissionView = storedProjection(input.session.state).view,
) {
  const { session, task, taskId } = input;
  const table = T.readTaskTable(session.state);
  const record = T.findTask(table, taskId);
  if (
    admissionView.tasks[taskId]?.status !== "running" ||
    !T.isTaskAvailable(record, task.toolName)
  ) {
    return {
      refusal: "task-unavailable" as const,
      result: createRuntimeToolResultFromValue({
        callId: task.callId,
        isError: true,
        output: { code: UNKNOWN_TASK_CODE, message: renderUnknownTaskError(taskId, task.toolName) },
        toolName: task.toolName,
      }),
      session,
    };
  }
  if (!isWorking(admissionView, taskId)) {
    const overCap = tooManyTasks(input, admissionView);
    if (overCap) return { refusal: "task-limit" as const, result: overCap, session };
  }
  const recorded = T.recordTaskCall(table, taskId, {
    agentContext: input.agentContext,
    auth: input.auth,
    callId: task.callId,
    executeInput: task.executeInput,
    input: task.input,
    sequence: input.batchEvent.sequence,
    stepIndex: input.batchEvent.stepIndex,
    turnId: input.batchEvent.turnId,
  });
  if (recorded.send) await sendTaskRunCommands(recorded.send);
  return {
    result: toolResult(input, renderTaskSentReceipt(taskId)),
    session: T.writeTaskTable(session, recorded.table),
    started: taskCallStart(input, record),
  };
}

export function runEntryToStart(
  table: T.TaskTable,
  view: ProjectionView,
  task: RuntimeWorkflowTaskRequest,
): WorkflowToolRunEntry | undefined {
  const { entry } = task;
  if (entry.entryPoint === "execute") return { entryPoint: "execute" };
  if (entry.entryPoint === "receive") return undefined;
  return T.findTask(table, entry.taskId) === undefined ||
    view.calls[task.callId]?.status === "settled"
    ? undefined
    : entry;
}

export function startsEveryRun(
  table: T.TaskTable,
  view: ProjectionView,
  list: readonly RuntimeWorkflowTaskRequest[],
): boolean {
  if (list.some((t) => t.entry.entryPoint === "receive")) return false;
  const starting = list.filter(
    (t) => t.entry.entryPoint !== "execute" && runEntryToStart(table, view, t) !== undefined,
  );
  return workingTasks(view).length + starting.length <= T.MAX_WORKING_TASKS;
}

async function sendTaskRunCommands(commands: T.TaskRunCommands): Promise<void> {
  for (const cmd of commands.commands) {
    const msg: WorkflowToolRunControlMessage =
      cmd.kind === "cancel"
        ? { kind: "cancel", reason: TASK_CANCEL_REASON }
        : { call: cmd.call, kind: "call" };
    await ignoreGoneTarget(resumeRoutedHook(commands.run.hookToken, msg));
  }
}

const failureMessage = (message: WorkflowToolRunOutcomeMessage) => {
  const out = workflowToolRunFailureOutput(message);
  if (typeof out === "string") return out;
  const desc = typeof out === "object" && out !== null ? Reflect.get(out, "message") : undefined;
  return typeof desc === "string" ? desc : JSON.stringify(out);
};

function countTaskRunUsage(
  table: T.TaskTable,
  taskId: string,
  message: Extract<TaskRunMessage, { readonly kind: "outcome" | "reply" | "usage" }>,
): { readonly table: T.TaskTable; readonly spend?: TokenUsage } {
  const run = T.findTask(table, taskId)?.run;
  if (message.usage === undefined || run?.runId !== message.from.runId) return { table };
  const d = usageSince(message.usage, run.usage);
  const changed =
    d.inputTokens !== 0 ||
    d.outputTokens !== 0 ||
    d.cacheReadTokens !== 0 ||
    d.cacheWriteTokens !== 0 ||
    (d.costUsd !== undefined && (d.costUsd !== 0 || run.usage?.costUsd === undefined));
  return {
    spend: changed ? d : undefined,
    table: T.recordTaskRunUsage(table, taskId, message.usage),
  };
}

async function commitTaskDecisions(
  input: SessionStepState,
  sessionState: DurableSessionState,
  decisions: { readonly settles: readonly Decision[]; readonly withdraws: readonly Decision[] },
) {
  const relayed = await commitSessionStep(
    { ...input, sessionState },
    (v) => decisions.withdraws.map((d) => d(v)),
    { origin: "relayed" },
  );
  return await commitSessionStep(
    { ...input, ...relayed },
    (v) => decisions.settles.map((d) => d(v)),
    { origin: "own" },
  );
}

const spent =
  (
    settles: readonly Decision[],
    sourceCallId: string | undefined,
    spend: TokenUsage,
    taskId: string,
  ): Decision =>
  (v) =>
    taskSpend(v, { settling: settles.flatMap((d) => d(v).events), sourceCallId, spend, taskId });

export async function applyTaskRunMessage(
  input: SessionStepState & { readonly message: TaskRunMessage },
): Promise<PublishedSessionEvents> {
  const { message } = input;
  const taskId = message.from.taskId;
  const session = readDurableSession(input.sessionState);
  if (taskId === undefined)
    return { serializedContext: input.serializedContext, sessionState: input.sessionState };
  let table = T.readTaskTable(session.state);
  const cancelled = T.isCancelledTaskRun(table, taskId, message.from.runId);
  const ended = storedProjection(session.state).view?.tasks[taskId]?.status === "ended";
  if (cancelled && (message.kind === "usage" || message.kind === "outcome")) {
    const counted = countTaskRunUsage(table, taskId, message);
    table =
      message.kind === "outcome"
        ? T.finishTaskRun(counted.table, taskId, message.from.runId)
        : counted.table;
    return await commitSessionStep(
      { ...input, sessionState: saveTable(input.sessionState, session, table) },
      (v) => [lateTaskSpend(v, counted.spend)],
      { origin: "own" },
    );
  }
  if (cancelled && message.kind === "started") {
    await ignoreGoneTarget(
      resumeRoutedHook(T.findTask(table, taskId)!.run!.hookToken, {
        kind: "end",
        reason: TASK_CANCEL_REASON,
      }),
    );
    return { serializedContext: input.serializedContext, sessionState: input.sessionState };
  }
  if (ended || !T.isActiveTaskRun(table, taskId, message.from.runId)) {
    return { serializedContext: input.serializedContext, sessionState: input.sessionState };
  }
  const settles: Decision[] = [];
  const withdraws: Decision[] = [];
  let spend: TokenUsage | undefined;
  if (message.kind === "started") {
    const started = T.markTaskRunStarted(table, taskId, message.from.runId);
    table = started.table;
    if (started.held) await sendTaskRunCommands(started.held);
  } else if (
    message.kind === "reply" &&
    T.findTask(table, taskId)?.run?.runId === message.from.runId
  ) {
    ({ spend, table } = countTaskRunUsage(table, taskId, message));
    const outcome: T.TaskOutcome = { output: message.output, status: "completed" };
    const record = T.findTask(table, taskId);
    const settled = T.settleTaskCalls(table, { callIds: message.callIds, outcome, taskId });
    table = settled.table;
    if (record) settles.push((v) => settleTask(v, { calls: settled.settled, outcome }));
  } else if (message.kind === "usage") {
    ({ spend, table } = countTaskRunUsage(table, taskId, message));
  } else if (
    message.kind === "outcome" &&
    T.findTask(table, taskId)?.run?.runId === message.from.runId
  ) {
    ({ spend, table } = countTaskRunUsage(table, taskId, message));
    const outcome: T.TaskOutcome =
      message.result.status === "completed"
        ? { output: message.result.output, status: "completed" }
        : message.result.status === "failed"
          ? { error: failureMessage(message), status: "failed" }
          : { status: "cancelled" };
    const record = T.findTask(table, taskId);
    const settled = T.settleRemainingTaskCalls(table, taskId, outcome);
    if (record) settles.push((v) => settleTask(v, { calls: settled.settled, outcome }));
    if (spend) settles.push(spent([...settles], message.from.callId, spend, taskId));
    spend = undefined;
    const requestIds = runRequestIds(session, message.from.runId);
    withdraws.push((v) => finishRun(v, { requestIds, taskId }));
    settles.push((v) => endTask(v, { outcome, taskId }));
    table = T.finishTaskRun(settled.table, taskId, message.from.runId);
  }
  return await commitTaskDecisions(input, saveTable(input.sessionState, session, table), {
    settles: spend ? [...settles, spent(settles, message.from.callId, spend, taskId)] : settles,
    withdraws,
  });
}

function finishCancelledRuns(
  committed: PublishedSessionEvents,
  cancelledOutright: readonly string[],
): PublishedSessionEvents {
  if (!cancelledOutright.length) return committed;
  const current = readDurableSession(committed.sessionState);
  let finished = T.readTaskTable(current.state);
  const set = new Set(cancelledOutright);
  for (const r of finished.tasks)
    if (r.run && set.has(r.run.runId)) finished = T.finishTaskRun(finished, r.id, r.run.runId);
  return { ...committed, sessionState: saveTable(committed.sessionState, current, finished) };
}

export async function cancelTasksStep(
  input: SessionStepInput & TaskCancellationInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, cancelTasks);
}

export async function cancelTasks(
  input: SessionStepState & TaskCancellationInput,
): Promise<PublishedSessionEvents> {
  const session = readDurableSession(input.sessionState);
  let table = T.readTaskTable(session.state);
  const settles: Decision[] = [];
  const withdraws: Decision[] = [];
  const outcome: T.TaskOutcome = { reason: input.reason, status: "cancelled" };
  const targets: RunStopTarget[] = [];
  const calls = input.turnCalls === true ? waitedCallRuns(session) : [];
  for (const taskId of input.taskIds) {
    const record = T.findTask(table, taskId);
    const cancelled = T.cancelTask(table, taskId);
    table = cancelled.table;
    if (record) settles.push((v) => settleTask(v, { calls: cancelled.settled, outcome }));
    const ends = record?.resumable === false || record?.kind === "agent";
    if (ends) settles.push((v) => endTask(v, { outcome, taskId }));
    if (!cancelled.send) continue;
    if (ends) {
      const requestIds = runRequestIds(session, cancelled.send.run.runId);
      const reason = input.reason === "superseded-by-message" ? "superseded-by-message" : undefined;
      withdraws.push((v) => finishRun(v, { reason, requestIds, taskId }));
    }
    targets.push({ ends, run: cancelled.send.run });
  }
  const committed = await commitTaskDecisions(
    input,
    saveTable(input.sessionState, session, table),
    { settles, withdraws },
  );
  const [cancelledOutright] = await Promise.all([
    stopRuns(
      targets.filter((t) => t.ends),
      { kind: "end", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    ),
    stopRuns(
      targets.filter((t) => !t.ends),
      { kind: "cancel", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    ),
    stopRuns(calls, { kind: "cancel", reason: TURN_CANCEL_REASON }),
  ]);
  return finishCancelledRuns(committed, cancelledOutright);
}

export async function retireIdleTasksStep(
  input: SessionStepInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, async (step) => {
    const session = readDurableSession(step.sessionState);
    const { retired, table } = T.retireIdleResumableTasks(T.readTaskTable(session.state));
    if (!retired.length)
      return { serializedContext: step.serializedContext, sessionState: step.sessionState };
    const outcome: T.TaskOutcome = { reason: "deployment-handoff", status: "cancelled" };
    const committed = await commitSessionStep(
      { ...step, sessionState: saveTable(step.sessionState, session, table) },
      (v) => retired.map(({ taskId }) => endTask(v, { outcome, taskId })),
      { origin: "own" },
    );
    const cancelledOutright = await stopRuns(
      retired.map(({ run }) => ({ ends: true, run })),
      { kind: "end", reason: DEPLOYMENT_HANDOFF_TASK_END_REASON },
      { waitForEnd: false },
    );
    return finishCancelledRuns(committed, cancelledOutright);
  });
}
