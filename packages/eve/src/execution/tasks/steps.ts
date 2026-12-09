import { contextStorage, type ContextContainer } from "#context/container.js";
import { deserializeContext } from "#context/serialize.js";
import { sessionAgent } from "#definitions/agent.js";
import { resolveSessionSandboxTarget } from "#execution/coordination-dispatch-shared.js";
import {
  readDurableSession,
  replaceDurableSessionSnapshot,
  type DurableSession,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import { cancelUndispatchedBashTasks } from "#execution/sandbox/bash-job-steps.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import {
  cancelTask,
  findTask,
  finishTaskRun,
  isActiveTaskRun,
  isCancelledTaskRun,
  markTaskRunStarted,
  readTaskTable,
  recordTaskRunUsage,
  settleRemainingTaskCalls,
  settleTaskCalls,
  workingTasks,
  writeTaskTable,
  type TaskCall,
  type TaskOutcome,
  type TaskRecord,
  type TaskRunCommand,
  type TaskRunCommands,
  type TaskTable,
} from "#execution/tasks/table.js";
import { ignoreGoneTarget } from "#execution/tasks/workflow-target.js";
import { usageSince } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type {
  PublishedSessionEvents,
  SessionEventOrigin,
  SessionStepInput,
  SessionStepState,
} from "#execution/publish-session-events.js";
import { commitSessionStep } from "#execution/publish-session-events.js";
import { type SessionStateTransition } from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type {
  WorkflowToolRunControlMessage,
  WorkflowToolRunMessage,
  WorkflowToolRunOutcomeMessage,
} from "#execution/tools/workflow/messages.js";
import { workflowToolRunFailureOutput } from "#execution/tools/workflow/owner-inbox.js";
import { readHitlState } from "#harness/hitl/index.js";
import {
  commitTransitions,
  dropClosedRecords,
  saveTransition,
  sessionView,
  type Transition,
} from "#harness/session-machine/commit.js";
import { currentProjection, saveSessionProjection } from "#harness/session-machine/current.js";
import { endTask, settleTask } from "#harness/session-machine/host-transitions.js";
import { finishRun } from "#harness/session-machine/transitions.js";
import { lateTaskSpend, taskSpend } from "#harness/session-machine/runs.js";
import {
  storedProjection,
  suspendedSteps,
  type SessionView,
} from "#harness/session-machine/view.js";
import type { Commit, HarnessSession } from "#harness/types.js";
import type { SessionProjection } from "#protocol/session-projection.js";
import { stopRuns, waitedCallRuns, type RunStopTarget } from "#execution/stop-runs.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import type { TaskCancelReason } from "#execution/tasks/table.js";

export type TaskRunMessage = Extract<
  WorkflowToolRunMessage,
  { readonly kind: "outcome" | "reply" | "started" | "usage" }
>;

const TASK_CANCEL_REASON = "The task was cancelled.";
const TURN_CANCEL_REASON = "The turn that called the tool was cancelled.";

export async function applyTaskRunMessage(
  input: SessionStepState & { readonly message: TaskRunMessage },
): Promise<PublishedSessionEvents> {
  const { message } = input;
  const taskId = message.from.taskId;
  const session = readDurableSession(input.sessionState);
  if (taskId === undefined) {
    return { serializedContext: input.serializedContext, sessionState: input.sessionState };
  }
  let table = readTaskTable(session.state);
  const cancelled = isCancelledTaskRun(table, taskId, message.from.runId);
  const ended = storedProjection(session.state).view?.tasks[taskId]?.status === "ended";
  if (cancelled && (message.kind === "usage" || message.kind === "outcome")) {
    const counted = countTaskRunUsage(table, taskId, message);
    table =
      message.kind === "outcome"
        ? finishTaskRun(counted.table, taskId, message.from.runId)
        : counted.table;
    return await commitSessionStep(
      { ...input, sessionState: saveTable(input.sessionState, session, table) },
      (view) => [lateTaskSpend(view, counted.spend)],
      { origin: "own" },
    );
  }
  if (cancelled && message.kind === "started") {
    await ignoreGoneTarget(
      resumeRoutedHook(findTask(table, taskId)!.run!.hookToken, {
        kind: "end",
        reason: TASK_CANCEL_REASON,
      }),
    );
    return { serializedContext: input.serializedContext, sessionState: input.sessionState };
  }
  if (ended || !isActiveTaskRun(table, taskId, message.from.runId))
    return { serializedContext: input.serializedContext, sessionState: input.sessionState };
  const settles: Decision[] = [];
  const withdraws: Decision[] = [];
  let spend: TokenUsage | undefined;
  switch (message.kind) {
    case "started": {
      const started = markTaskRunStarted(table, taskId, message.from.runId);
      table = started.table;
      if (started.held !== undefined) await sendTaskRunCommands(started.held);
      break;
    }
    case "reply": {
      if (findTask(table, taskId)?.run?.runId !== message.from.runId) break;
      ({ table, spend } = countTaskRunUsage(table, taskId, message));
      const outcome: TaskOutcome = { output: message.output, status: "completed" };
      const record = findTask(table, taskId);
      const settled = settleTaskCalls(table, { callIds: message.callIds, outcome, taskId });
      table = settled.table;
      settles.push(...taskSettled(record, settled.settled, outcome));
      break;
    }
    case "usage":
      ({ table, spend } = countTaskRunUsage(table, taskId, message));
      break;
    case "outcome": {
      if (findTask(table, taskId)?.run?.runId !== message.from.runId) break;
      ({ table, spend } = countTaskRunUsage(table, taskId, message));
      const outcome = toOutcome(message);
      const record = findTask(table, taskId);
      const settled = settleRemainingTaskCalls(table, taskId, outcome);
      settles.push(...taskSettled(record, settled.settled, outcome));
      if (spend !== undefined)
        settles.push(spent([...settles], message.from.callId, spend, taskId));
      spend = undefined;
      const requestIds = runRequestIds(session, message.from.runId);
      withdraws.push((view) => finishRun(view, { requestIds, taskId }));
      settles.push((view) => endTask(view, { outcome, taskId }));
      table = finishTaskRun(settled.table, taskId, message.from.runId);
      break;
    }
  }
  return await commitTaskDecisions(input, saveTable(input.sessionState, session, table), {
    settles:
      spend === undefined
        ? settles
        : [...settles, spent(settles, message.from.callId, spend, taskId)],
    withdraws,
  });
}

export async function cancelTasksStep(
  input: SessionStepInput & TaskCancellationInput,
): Promise<SessionStateTransition> {
  "use step";
  return await withSessionStateDelta(input, cancelTasks);
}

interface TaskCancellationInput {
  readonly reason: TaskCancelReason;
  readonly taskIds: readonly string[];
  readonly turnCalls?: boolean;
}

async function cancelTasks(
  input: SessionStepState & TaskCancellationInput,
): Promise<PublishedSessionEvents> {
  const session = readDurableSession(input.sessionState);
  let table = readTaskTable(session.state);
  const settles: Decision[] = [];
  const withdraws: Decision[] = [];
  const outcome: TaskOutcome = { reason: input.reason, status: "cancelled" };
  const targets: RunStopTarget[] = [];
  const undispatchedTaskIds = new Set<string>();
  const calls = input.turnCalls === true ? waitedCallRuns(session) : [];
  for (const taskId of input.taskIds) {
    const record = findTask(table, taskId);
    const cancelled = cancelTask(table, taskId);
    table = cancelled.table;
    settles.push(...taskSettled(record, cancelled.settled, outcome));
    if (record?.resumable === false || record?.kind === "agent")
      settles.push((view) => endTask(view, { outcome, taskId }));
    if (cancelled.send === undefined) {
      if (record?.run === undefined) undispatchedTaskIds.add(taskId);
      continue;
    }
    if (record?.resumable === false || record?.kind === "agent") {
      const requestIds = runRequestIds(session, cancelled.send.run.runId);
      const reason = input.reason === "superseded-by-message" ? "superseded-by-message" : undefined;
      withdraws.push((view) => finishRun(view, { reason, requestIds, taskId }));
    }
    targets.push({
      ends: record?.resumable === false || record?.kind === "agent",
      run: cancelled.send.run,
    });
  }
  const committed = await commitTaskDecisions(
    input,
    saveTable(input.sessionState, session, table),
    { settles, withdraws },
  );
  const undispatchedTasks =
    undispatchedTaskIds.size === 0
      ? []
      : suspendedSteps(session.state).flatMap((step) =>
          step.tasks.filter(
            (task) => "taskId" in task.entry && undispatchedTaskIds.has(task.entry.taskId),
          ),
        );
  const [cancelledOutright] = await Promise.all([
    stopRuns(
      targets.filter((target) => target.ends),
      { kind: "end", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    ),
    stopRuns(
      targets.filter((target) => !target.ends),
      { kind: "cancel", reason: TASK_CANCEL_REASON },
      { waitForEnd: false },
    ),
    stopRuns(calls, { kind: "cancel", reason: TURN_CANCEL_REASON }),
    cancelUndispatchedBashTasks(undispatchedTasks, async () => {
      const ctx = await deserializeContext(input.serializedContext);
      return {
        agent: sessionAgent(ctx),
        ...resolveSessionSandboxTarget(ctx.get(ChannelKey)?.state, session),
      };
    }),
  ]);
  if (cancelledOutright.length === 0) return committed;
  const current = readDurableSession(committed.sessionState);
  let finished = readTaskTable(current.state);
  const cancelledRuns = new Set(cancelledOutright);
  for (const record of finished.tasks) {
    if (record.run !== undefined && cancelledRuns.has(record.run.runId))
      finished = finishTaskRun(finished, record.id, record.run.runId);
  }
  return { ...committed, sessionState: saveTable(committed.sessionState, current, finished) };
}

export async function cancelWaitingSubagentTasks(input: {
  readonly ctx: ContextContainer;
  readonly drain: () => Promise<void>;
  readonly publish: (events: Commit, origin: SessionEventOrigin) => Promise<void>;
  readonly session: HarnessSession;
  readonly taskIds: readonly string[];
}): Promise<HarnessSession> {
  let table = readTaskTable(input.session.state);
  const settles: Decision[] = [];
  const withdraws: Decision[] = [];
  const outcome: TaskOutcome = { reason: "superseded-by-message", status: "cancelled" };
  const targets: RunStopTarget[] = [];
  for (const taskId of input.taskIds) {
    const record = findTask(table, taskId);
    const cancelled = cancelTask(table, taskId);
    table = cancelled.table;
    settles.push(...taskSettled(record, cancelled.settled, outcome));
    if (record?.resumable === false || record?.kind === "agent") {
      settles.push((view) => endTask(view, { outcome, taskId }));
    }
    if (cancelled.send === undefined) continue;
    if (record?.resumable === false || record?.kind === "agent") {
      const requestIds = runRequestIds(input.session, cancelled.send.run.runId);
      withdraws.push((view) =>
        finishRun(view, { reason: "superseded-by-message", requestIds, taskId }),
      );
    }
    targets.push({ ends: true, run: cancelled.send.run });
  }
  let nextSession: HarnessSession = writeTaskTable(input.session, table);
  const applyDecisions = async (
    decisions: readonly Decision[],
    origin: SessionEventOrigin,
  ): Promise<void> => {
    if (decisions.length === 0) return;
    const view = sessionView(currentProjection(input.ctx), nextSession.state);
    const transitions = decisions.map((decide) => decide(view));
    const events = commitTransitions(transitions);
    if (events.length === 0) return;
    for (const transition of transitions) nextSession = saveTransition(nextSession, transition);
    await contextStorage.run(input.ctx, () => input.publish(events, origin));
    await input.drain();
    nextSession = dropClosedRecords(nextSession, currentProjection(input.ctx));
    nextSession = saveSessionProjection(nextSession, input.ctx);
  };
  await applyDecisions(withdraws, "relayed");
  await applyDecisions(settles, "own");
  return await stopCancelledTaskRuns(nextSession, targets);
}

export async function reconcileInterruptedTasks(input: {
  readonly projection: SessionProjection;
  readonly session: HarnessSession;
  readonly since: number;
}): Promise<{
  readonly session: HarnessSession;
  readonly superseded: readonly TaskRecord[];
}> {
  const view = input.projection.view;
  let table = readTaskTable(input.session.state);
  const targets: RunStopTarget[] = [];
  const superseded: TaskRecord[] = [];
  let changed = false;
  for (const record of workingTasks(table)) {
    const row = view.tasks[record.id];
    if (row?.status !== "ended" || row.outcome !== "cancelled") continue;
    changed = true;
    const cancelled = cancelTask(table, record.id);
    table = cancelled.table;
    if (cancelled.send !== undefined) targets.push({ ends: true, run: cancelled.send.run });
    if (
      row.reason === "superseded-by-message" &&
      row.closedAt !== undefined &&
      row.closedAt >= input.since
    ) {
      superseded.push(record);
    }
  }
  if (!changed) return { session: input.session, superseded };
  const nextSession = dropClosedRecords(writeTaskTable(input.session, table), input.projection);
  return {
    session: targets.length === 0 ? nextSession : await stopCancelledTaskRuns(nextSession, targets),
    superseded,
  };
}

async function stopCancelledTaskRuns(
  session: HarnessSession,
  targets: readonly RunStopTarget[],
): Promise<HarnessSession> {
  const cancelledOutright = await stopRuns(
    targets,
    { kind: "end", reason: TASK_CANCEL_REASON },
    { waitForEnd: false },
  );
  if (cancelledOutright.length === 0) return session;
  let finished = readTaskTable(session.state);
  const cancelledRuns = new Set(cancelledOutright);
  for (const record of finished.tasks) {
    if (record.run !== undefined && cancelledRuns.has(record.run.runId)) {
      finished = finishTaskRun(finished, record.id, record.run.runId);
    }
  }
  return writeTaskTable(session, finished);
}

type Decision = (view: SessionView) => Transition;

async function commitTaskDecisions(
  input: SessionStepState,
  sessionState: DurableSessionState,
  decisions: { readonly settles: readonly Decision[]; readonly withdraws: readonly Decision[] },
): Promise<PublishedSessionEvents> {
  const relayed = await commitSessionStep(
    { ...input, sessionState },
    (view) => decisions.withdraws.map((decide) => decide(view)),
    { origin: "relayed" },
  );
  return await commitSessionStep(
    { ...input, ...relayed },
    (view) => decisions.settles.map((decide) => decide(view)),
    { origin: "own" },
  );
}

function spent(
  settles: readonly Decision[],
  sourceCallId: string | undefined,
  spend: TokenUsage,
  taskId: string,
): Decision {
  return (view) =>
    taskSpend(view, {
      settling: settles.flatMap((decide) => decide(view).events),
      sourceCallId,
      spend,
      taskId,
    });
}

function taskSettled(
  record: TaskRecord | undefined,
  calls: readonly TaskCall[],
  outcome: TaskOutcome,
): readonly Decision[] {
  if (record === undefined) return [];
  return [(view) => settleTask(view, { calls, outcome })];
}

export async function sendTaskRunCommands(commands: TaskRunCommands): Promise<void> {
  for (const command of commands.commands) {
    await ignoreGoneTarget(resumeRoutedHook(commands.run.hookToken, toControlMessage(command)));
  }
}

function toControlMessage(command: TaskRunCommand): WorkflowToolRunControlMessage {
  switch (command.kind) {
    case "cancel":
      return { kind: "cancel", reason: TASK_CANCEL_REASON };
    case "call":
      return { call: command.call, kind: "call" };
  }
}

function toOutcome(message: WorkflowToolRunOutcomeMessage): TaskOutcome {
  switch (message.result.status) {
    case "completed":
      return { output: message.result.output, status: "completed" };
    case "failed":
      return { error: failureMessage(message), status: "failed" };
    case "cancelled":
      return { status: "cancelled" };
  }
}

function failureMessage(message: WorkflowToolRunOutcomeMessage): string {
  const output = workflowToolRunFailureOutput(message);
  if (typeof output === "string") return output;
  const described =
    typeof output === "object" && output !== null ? Reflect.get(output, "message") : undefined;
  return typeof described === "string" ? described : JSON.stringify(output);
}

function countTaskRunUsage(
  table: TaskTable,
  taskId: string,
  message: Extract<TaskRunMessage, { readonly kind: "outcome" | "reply" | "usage" }>,
): { readonly table: TaskTable; readonly spend?: TokenUsage } {
  const run = findTask(table, taskId)?.run;
  if (message.usage === undefined || run?.runId !== message.from.runId) return { table };
  const delta = usageSince(message.usage, run.usage);
  const changed =
    delta.inputTokens !== 0 ||
    delta.outputTokens !== 0 ||
    delta.cacheReadTokens !== 0 ||
    delta.cacheWriteTokens !== 0 ||
    (delta.costUsd !== undefined && (delta.costUsd !== 0 || run.usage?.costUsd === undefined));
  return {
    table: recordTaskRunUsage(table, taskId, message.usage),
    spend: changed ? delta : undefined,
  };
}

function runRequestIds(session: Pick<DurableSession, "state">, runId: string): readonly string[] {
  return [...readHitlState(session.state).relays]
    .filter(([, route]) => route.runId === runId)
    .map(([requestId]) => requestId);
}

function saveTable(
  state: DurableSessionState,
  session: DurableSession,
  table: TaskTable,
): DurableSessionState {
  return replaceDurableSessionSnapshot({ session: writeTaskTable(session, table), state });
}
