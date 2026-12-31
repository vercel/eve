import { endOpenedWorkflowChildSessions } from "#execution/agent-sessions/child-teardown.js";
import { openWorkflowChildSessions } from "#execution/agent-sessions/child-wake.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { stopRuns } from "#execution/stop-runs.js";
import { liveWorkflowRuns } from "#execution/tools/workflow/continuation-state.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("execution.terminate-child-sessions");

export async function terminateChildSessionsStep(input: {
  readonly sessionState: DurableSessionState;
}): Promise<void> {
  "use step";

  let runs;
  let openChildren;
  try {
    const state = readDurableSession(input.sessionState).state;
    runs = liveWorkflowRuns(state);
    openChildren = openWorkflowChildSessions(state);
  } catch (error) {
    logError(log, "failed to read child sessions for termination", error, {
      parentSessionId: input.sessionState.sessionId,
    });
    return;
  }
  await Promise.all([
    stopRuns(
      runs.map((run) => ({ ends: true, run })),
      { kind: "end", reason: "The session ended." },
    ),
    openChildren.length > 0
      ? endOpenedWorkflowChildSessions(openChildren.map((entry) => entry.session))
      : Promise.resolve(),
  ]);
}

export async function reportChildSessionTeardownFailureStep(input: {
  readonly error: unknown;
  readonly parentSessionId: string;
}): Promise<void> {
  "use step";

  logError(log, "failed to terminate child sessions", input.error, {
    parentSessionId: input.parentSessionId,
  });
}
