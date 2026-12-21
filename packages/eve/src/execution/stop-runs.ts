import { WORKFLOW_CANCELLATION_SETTLE_MS } from "#execution/tools/workflow/cancellation-policy.js";
import type { WorkflowToolRunControlMessage } from "#execution/tools/workflow/messages.js";
import type { WorkflowToolRunAddress } from "#execution/tools/workflow/types.js";
import { isRunTargetGone } from "#shared/run-errors.js";
import { pollUntil } from "#shared/poll-until.js";
import { readWorkflowToolContinuations } from "#execution/tools/workflow/continuation-state.js";
import { storedProjection, turnPosition } from "#harness/session-machine/view.js";
import type { SessionStateMap } from "#harness/types.js";
import {
  cancelRoutedRun,
  resumeRoutedHook,
  routedRunEnded,
  routedRunLive,
} from "#execution/hosts.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("execution.stop-runs");
const INTERRUPT_MESSAGE: WorkflowToolRunControlMessage = { kind: "interrupt" };
const RUN_START_TIMEOUT_MS = 30_000;

export type RunStop = Extract<WorkflowToolRunControlMessage, { readonly kind: "cancel" | "end" }>;

export interface RunStopTarget {
  readonly run: WorkflowToolRunAddress;
  readonly ends: boolean;
}

export function waitedCallRuns(session: {
  readonly sessionId: string;
  readonly state?: SessionStateMap;
}): RunStopTarget[] {
  try {
    const turnId = turnPosition(storedProjection(session.state)).turnId;
    const { foreground } = readWorkflowToolContinuations(session.state);
    return foreground.flatMap(({ state }) =>
      (state.phase === "running" || state.phase === "interrupting") &&
      (turnId === "" || state.turnId === turnId)
        ? [{ ends: true, run: { hookToken: state.hookToken, runId: state.runId } }]
        : [],
    );
  } catch (error) {
    logError(log, "failed to read the workflow tool calls a cancelled turn waits on", error, {
      sessionId: session.sessionId,
    });
    return [];
  }
}

export async function deliverWorkflowRunInterrupt(run: WorkflowToolRunAddress): Promise<void> {
  const settled = await pollUntil(async () => {
    try {
      await resumeRoutedHook(run.hookToken, INTERRUPT_MESSAGE);
      return true;
    } catch (error) {
      if (!isRunTargetGone(error)) throw error;
    }
    return (await routedRunEnded(run.runId)) ? true : undefined;
  }, RUN_START_TIMEOUT_MS);
  if (settled === undefined) {
    throw new Error(
      `Workflow tool run "${run.runId}" did not start taking commands within ${RUN_START_TIMEOUT_MS / 1000} seconds, so it has not received the interrupt yet.`,
    );
  }
}

export async function stopRuns(
  targets: readonly RunStopTarget[],
  stop: RunStop,
  options: { readonly waitForEnd?: boolean } = {},
): Promise<readonly string[]> {
  const signalled = await Promise.all(
    targets.map(async (target) => ({ target, told: await tell(target.run, stop) })),
  );
  const ending = signalled.filter(({ target }) => target.ends);
  const lingering =
    options.waitForEnd === false
      ? []
      : await runsStillRunning(
          ending.filter(({ told }) => told).map(({ target }) => target.run.runId),
        );
  const unreachable = ending.filter(({ told }) => !told).map(({ target }) => target.run.runId);
  const cancelled = await Promise.all(
    [...unreachable, ...lingering].map(async (runId) =>
      (await cancelOutright(runId, stop.reason)) ? [runId] : [],
    ),
  );
  return cancelled.flat();
}

async function tell(run: WorkflowToolRunAddress, stop: RunStop): Promise<boolean> {
  try {
    await resumeRoutedHook(run.hookToken, stop);
    return true;
  } catch (error) {
    if (!isRunTargetGone(error)) {
      logError(log, "failed to tell a run to stop; cancelling it outright", error, {
        runId: run.runId,
      });
    }
    return false;
  }
}

async function runsStillRunning(runIds: readonly string[]): Promise<readonly string[]> {
  let running = runIds;
  const deadline = Date.now() + WORKFLOW_CANCELLATION_SETTLE_MS;
  while (running.length > 0 && Date.now() < deadline) {
    const statuses = await Promise.all(
      running.map(async (runId) => ({ runId, live: await routedRunLive(runId) })),
    );
    running = statuses.filter(({ live }) => live).map(({ runId }) => runId);
    if (running.length > 0) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return running;
}

async function cancelOutright(runId: string, reason: string): Promise<boolean> {
  try {
    return await cancelRoutedRun(runId, reason);
  } catch (error) {
    if (!isRunTargetGone(error)) {
      logError(log, "failed to cancel a run; it may run to completion", error, { runId });
    }
    return false;
  }
}
