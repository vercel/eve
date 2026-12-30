import { stopRuns, type RunStopTarget } from "#execution/stop-runs.js";
import {
  packJsonRecord,
  readWorkflowToolContinuations,
  TASK_CANCEL_REASON,
  type WorkflowToolDetachedState,
  type WorkflowToolTaskSummary,
} from "#execution/tools/workflow/continuation-state.js";
import { dropClosedRecords, saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { endContinuation, saveContinuations } from "#harness/session-machine/transitions.js";
import type { HarnessSession } from "#harness/types.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { SessionProjection } from "#protocol/session-projection.js";

export async function reconcileInterruptedTasks(input: {
  readonly projection: SessionProjection;
  readonly session: HarnessSession;
  readonly since: number;
}): Promise<{
  readonly session: HarnessSession;
  readonly superseded: readonly WorkflowToolTaskSummary[];
}> {
  const view = input.projection.view;
  const { detached: workflowDetached } = readWorkflowToolContinuations(input.session.state);
  const updates: ToolContinuation[] = [];
  const targets: RunStopTarget[] = [];
  const superseded: WorkflowToolTaskSummary[] = [];

  for (const { continuation, state } of workflowDetached) {
    if (state.cancelled === true || state.activeCalls.length === 0) continue;
    const row = view.tasks[state.taskId];
    if (row?.status !== "ended" || row.outcome !== "cancelled") continue;
    const { heldCommands: _h, ...clean } = state;
    const nextState: WorkflowToolDetachedState = {
      ...clean,
      activeCalls: [],
      cancelled: true,
    };
    updates.push({
      ...continuation,
      state: packJsonRecord(nextState),
      task: continuation.task && {
        ...continuation.task,
        holdsTurn: false,
        keepTaskOpen: undefined,
        resumable: undefined,
        status: "cancelled",
        waitingOn: undefined,
      },
    });
    targets.push({ ends: true, run: { hookToken: state.hookToken, runId: state.runId } });
    if (
      row.reason === "superseded-by-message" &&
      row.closedAt !== undefined &&
      row.closedAt >= input.since
    ) {
      superseded.push({ id: state.taskId, kind: state.taskKind, name: state.toolName });
    }
  }

  if (updates.length === 0) return { session: input.session, superseded };
  const updated = saveTransition(
    input.session,
    saveContinuations(sessionView(input.projection, input.session.state), updates),
  );
  const nextSession = dropClosedRecords(updated, input.projection);
  return {
    session:
      targets.length === 0
        ? nextSession
        : await stopCancelledTaskRuns(nextSession, input.projection, targets),
    superseded,
  };
}

async function stopCancelledTaskRuns(
  session: HarnessSession,
  projection: SessionProjection,
  targets: readonly RunStopTarget[],
): Promise<HarnessSession> {
  const cancelledOutright = await stopRuns(
    targets,
    { kind: "end", reason: TASK_CANCEL_REASON },
    { waitForEnd: false },
  );
  if (cancelledOutright.length === 0) return session;
  const outright = new Set(cancelledOutright);
  let next = session;
  for (const { continuation, state } of readWorkflowToolContinuations(next.state).detached) {
    if (!outright.has(state.runId)) continue;
    next = saveTransition(
      next,
      endContinuation(sessionView(projection, next.state), continuation.callId, "cancelled"),
    );
  }
  return next;
}
