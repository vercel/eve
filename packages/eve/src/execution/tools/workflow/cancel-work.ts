import { endOpenedWorkflowChildSessions } from "#execution/agent-sessions/child-teardown.js";
import {
  openWorkflowChildSessions,
  readWorkflowChildSessionsState,
  WORKFLOW_CHILD_SESSIONS_SLOT,
  type WorkflowChildSessionRecord,
} from "#execution/agent-sessions/child-wake.js";
import type { OpenedAgentSession } from "#execution/agent-sessions/start.js";
import { BUILTIN_DURABLE_CONTINUATION_KIND } from "#execution/core/tool-registration.js";
import {
  readDurableSession,
  replaceDurableSessionSnapshot,
  type DurableSession,
  type DurableSessionState,
} from "#execution/durable-session-store.js";
import {
  commitSessionStep,
  type PublishedSessionEvents,
  type SessionStepState,
} from "#execution/publish-session-events.js";
import { stopRuns, waitedCallRuns, type RunStopTarget } from "#execution/stop-runs.js";
import {
  DEPLOYMENT_HANDOFF_TASK_END_REASON,
  idleResumableWorkflowTasks,
  packJsonRecord,
  readWorkflowToolContinuations,
  TASK_CANCEL_REASON,
  TURN_CANCEL_REASON,
  type WorkflowToolDetachedState,
} from "#execution/tools/workflow/continuation-state.js";
import { readHitlState } from "#harness/hitl/index.js";
import { saveTransition, sessionView, type Transition } from "#harness/session-machine/commit.js";
import {
  endTask,
  settleTask,
  type TaskCallOutcome,
  type TaskCancelReason,
} from "#harness/session-machine/host-transitions.js";
import {
  endContinuation,
  finishRun,
  saveContinuations,
  withdrawInteractions,
} from "#harness/session-machine/transitions.js";
import {
  detachedContinuations,
  storedProjection,
  type SessionView,
} from "#harness/session-machine/view.js";
import type { ToolContinuation } from "#kernel/continuation.js";

export interface WorkflowWorkCancellationInput {
  readonly reason: TaskCancelReason;
  readonly taskIds: readonly string[];
  readonly turnCalls?: boolean;
}

type Decision = (view: SessionView) => Transition;

function runRequestIds(session: Pick<DurableSession, "state">, runId: string): string[] {
  return [...readHitlState(session.state).relays]
    .filter(([, route]) => route.runId === runId)
    .map(([id]) => id);
}

function updateDetachedEntry(
  entry: ToolContinuation,
  nextState: WorkflowToolDetachedState,
): ToolContinuation {
  const status = nextState.cancelled
    ? ("cancelled" as const)
    : nextState.activeCalls.length > 0
      ? ("working" as const)
      : ("idle" as const);
  return {
    ...entry,
    state: packJsonRecord(nextState),
    task: entry.task && {
      ...entry.task,
      holdsTurn: status === "working",
      ...(nextState.cancelled && { keepTaskOpen: undefined, resumable: undefined }),
      status,
      ...(status !== "working" && { waitingOn: undefined }),
    },
  };
}

function saveUpdatedContinuations(
  state: DurableSessionState,
  session: DurableSession,
  updates: readonly ToolContinuation[],
): DurableSessionState {
  if (updates.length === 0) return state;
  const view = sessionView(storedProjection(session.state), session.state);
  const nextSession = saveTransition(session, saveContinuations(view, updates));
  return replaceDurableSessionSnapshot({ session: nextSession, state });
}

function removeFinishedRuns(
  committed: PublishedSessionEvents,
  cancelledOutright: readonly string[],
): PublishedSessionEvents {
  if (cancelledOutright.length === 0) return committed;
  let session = readDurableSession(committed.sessionState);
  const outright = new Set(cancelledOutright);
  const { detached } = readWorkflowToolContinuations(session.state);
  let changed = false;
  for (const { continuation, state } of detached) {
    if (!outright.has(state.runId)) continue;
    const view = sessionView(storedProjection(session.state), session.state);
    session = saveTransition(session, endContinuation(view, continuation.callId, "cancelled"));
    changed = true;
  }
  if (!changed) return committed;
  return {
    ...committed,
    sessionState: replaceDurableSessionSnapshot({ session, state: committed.sessionState }),
  };
}

export async function cancelWorkflowWork(
  input: SessionStepState & WorkflowWorkCancellationInput,
): Promise<PublishedSessionEvents> {
  const session = readDurableSession(input.sessionState);
  const { detached: workflowDetached } = readWorkflowToolContinuations(session.state);
  const byTaskId = new Map(workflowDetached.map((item) => [item.state.taskId, item]));
  const updatedEntries: ToolContinuation[] = [];
  const settles: Decision[] = [];
  const withdraws: Decision[] = [];
  const outcome: TaskCallOutcome = { reason: input.reason, status: "cancelled" };
  const targets: RunStopTarget[] = [];
  const calls = input.turnCalls === true ? waitedCallRuns(session) : [];
  const durableSessionsToEnd: OpenedAgentSession[] = [];
  const durableDetached = detachedContinuations(session.state).filter(
    (entry) => entry.kind === BUILTIN_DURABLE_CONTINUATION_KIND,
  );
  const durableByTaskId = new Map(
    durableDetached.map((entry) => [entry.task?.taskId ?? entry.callId, entry]),
  );
  let nextDurableSession: DurableSession = session;
  let durableChanged = false;
  const childMap = { ...readWorkflowChildSessionsState(session.state) };
  let childrenChanged = false;

  for (const taskId of input.taskIds) {
    const found = byTaskId.get(taskId);
    if (found === undefined || found.state.cancelled === true) {
      const durable = durableByTaskId.get(taskId);
      if (durable !== undefined) {
        settles.push((v) =>
          endContinuation(v, durable.callId, "cancelled", { reason: input.reason }),
        );
        const childEntry =
          childMap[taskId] !== undefined
            ? ([taskId, childMap[taskId]!] as const)
            : Object.entries(childMap).find(([, rec]) => rec.activeCallId === durable.callId);
        if (childEntry !== undefined) {
          const [childName, rec] = childEntry;
          if (rec.address !== undefined && rec.context !== undefined && rec.closed !== true) {
            durableSessionsToEnd.push({
              address: rec.address,
              context: rec.context,
              key: rec.key,
            });
            const childSessionId = rec.address.sessionId;
            withdraws.push((v) => {
              const ids = Object.values(v.projection.view.interactions)
                .filter((row) => row.status === "open" && row.origin?.sessionId === childSessionId)
                .map((row) => row.interactionId);
              return withdrawInteractions(
                v,
                ids,
                input.reason === "superseded-by-message" ? "superseded-by-message" : "asker-ended",
              );
            });
          }
          childMap[childName] = {
            ...rec,
            cancelled: true,
            closed: true,
            state: "closed",
          };
          childrenChanged = true;
        }
      }
      continue;
    }
    const { continuation, state } = found;
    const isToolServe = state.resumable && state.taskKind !== "agent";
    const address = { hookToken: state.hookToken, runId: state.runId };

    if (isToolServe) {
      if (state.activeCalls.length === 0) continue;
      settles.push((v) => settleTask(v, { calls: state.activeCalls, outcome }));
      const nextState: WorkflowToolDetachedState = state.started
        ? (({ heldCommands: _h, ...rest }) => ({ ...rest, activeCalls: [] }))(state)
        : {
            ...state,
            activeCalls: [],
            heldCommands: [{ kind: "cancel", reason: TASK_CANCEL_REASON }],
          };
      updatedEntries.push(updateDetachedEntry(continuation, nextState));
      if (state.started) targets.push({ ends: false, run: address });
      continue;
    }

    if (state.activeCalls.length > 0) {
      settles.push((v) => settleTask(v, { calls: state.activeCalls, outcome }));
    }
    settles.push((v) => endTask(v, { outcome, taskId }));
    const requestIds = runRequestIds(session, state.runId);
    const reason = input.reason === "superseded-by-message" ? "superseded-by-message" : undefined;
    withdraws.push((v) => finishRun(v, { reason, requestIds, taskId }));
    const { heldCommands: _h, ...clean } = state;
    updatedEntries.push(
      updateDetachedEntry(continuation, {
        ...clean,
        activeCalls: [],
        cancelled: true,
      }),
    );
    targets.push({ ends: true, run: address });
  }

  let preparedSession = durableChanged ? nextDurableSession : session;
  if (childrenChanged) {
    const nextMapState = WORKFLOW_CHILD_SESSIONS_SLOT.write(preparedSession.state, childMap);
    preparedSession = {
      ...preparedSession,
      ...(nextMapState !== undefined && { state: nextMapState }),
    };
  }
  const baseState =
    durableChanged || childrenChanged
      ? replaceDurableSessionSnapshot({ session: preparedSession, state: input.sessionState })
      : input.sessionState;
  const nextState = saveUpdatedContinuations(baseState, preparedSession, updatedEntries);
  const relayed = await commitSessionStep(
    { ...input, sessionState: nextState },
    (v) => withdraws.map((d) => d(v)),
    { origin: "relayed" },
  );
  const committed = await commitSessionStep(
    { ...input, ...relayed },
    (v) => settles.map((d) => d(v)),
    { origin: "own" },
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
    durableSessionsToEnd.length > 0
      ? endOpenedWorkflowChildSessions(durableSessionsToEnd)
      : Promise.resolve(),
  ]);
  return removeFinishedRuns(committed, cancelledOutright);
}

export async function retireIdleWorkflowTasks(
  step: SessionStepState,
): Promise<PublishedSessionEvents> {
  const session = readDurableSession(step.sessionState);
  const idle = idleResumableWorkflowTasks(session.state);
  const workingDetachedIds = new Set(
    detachedContinuations(session.state)
      .filter((entry) => entry.task?.status !== "idle" && entry.task?.status !== "cancelled")
      .map((entry) => entry.task?.taskId ?? entry.callId),
  );
  const idleChildren = openWorkflowChildSessions(session.state).filter(
    ({ name }) => !workingDetachedIds.has(name),
  );
  if (idle.length === 0 && idleChildren.length === 0) {
    return { serializedContext: step.serializedContext, sessionState: step.sessionState };
  }
  const idleIds = new Set(idle.map((task) => task.taskId));
  const { detached: workflowDetached } = readWorkflowToolContinuations(session.state);
  const updates = workflowDetached.flatMap(({ continuation, state }) => {
    if (!idleIds.has(state.taskId)) return [];
    const { heldCommands: _h, ...clean } = state;
    return [
      updateDetachedEntry(continuation, {
        ...clean,
        activeCalls: [],
        cancelled: true,
        resumable: false,
      }),
    ];
  });
  let preparedSession = session;
  if (idleChildren.length > 0) {
    const updatedMap: Record<string, WorkflowChildSessionRecord> = {
      ...readWorkflowChildSessionsState(session.state),
    };
    for (const { name } of idleChildren) {
      const existing = updatedMap[name];
      if (existing !== undefined) {
        updatedMap[name] = { ...existing, closed: true, state: "closed" };
      }
    }
    const nextStateMap = WORKFLOW_CHILD_SESSIONS_SLOT.write(session.state, updatedMap);
    preparedSession = { ...session, ...(nextStateMap !== undefined && { state: nextStateMap }) };
  }
  const baseState =
    idleChildren.length > 0
      ? replaceDurableSessionSnapshot({ session: preparedSession, state: step.sessionState })
      : step.sessionState;
  const outcome: TaskCallOutcome = { reason: "deployment-handoff", status: "cancelled" };
  const allEndedTaskIds = [
    ...idle.map(({ taskId }) => taskId),
    ...idleChildren.map(({ name }) => name),
  ];
  const committed = await commitSessionStep(
    { ...step, sessionState: saveUpdatedContinuations(baseState, preparedSession, updates) },
    (v) =>
      allEndedTaskIds.flatMap((taskId) =>
        v.projection.view.tasks[taskId]?.status === "running"
          ? [endTask(v, { outcome, taskId })]
          : [],
      ),
    { origin: "own" },
  );
  const [cancelledOutright] = await Promise.all([
    stopRuns(
      idle.map(({ hookToken, runId }) => ({ ends: true, run: { hookToken, runId } })),
      { kind: "end", reason: DEPLOYMENT_HANDOFF_TASK_END_REASON },
      { waitForEnd: false },
    ),
    idleChildren.length > 0
      ? endOpenedWorkflowChildSessions(idleChildren.map((entry) => entry.session))
      : Promise.resolve(),
  ]);
  return removeFinishedRuns(committed, cancelledOutright);
}
