import { TASK_CANCEL_REASON } from "#hosts/workflow/tasks/steps.js";
import {
  cancelTask,
  finishTaskRun,
  readTaskTable,
  workingTasks,
  writeTaskTable,
  type TaskRecord,
} from "#execution/tasks/table.js";
import { stopRuns, type RunStopTarget } from "#execution/stop-runs.js";
import { dropClosedRecords } from "#harness/session-machine/commit.js";
import type { HarnessSession } from "#harness/types.js";
import type { SessionProjection } from "#protocol/session-projection.js";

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
