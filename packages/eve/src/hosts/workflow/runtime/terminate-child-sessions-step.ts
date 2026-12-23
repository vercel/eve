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
  try {
    runs = liveWorkflowRuns(readDurableSession(input.sessionState).state);
  } catch (error) {
    logError(log, "failed to read child sessions for termination", error, {
      parentSessionId: input.sessionState.sessionId,
    });
    return;
  }
  await stopRuns(
    runs.map((run) => ({ ends: true, run })),
    { kind: "end", reason: "The session ended." },
  );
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
