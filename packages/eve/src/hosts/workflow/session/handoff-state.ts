import { readDurableSession } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import { workflowToolContinuations } from "#execution/core/workflow-tool-runs.js";
import { holdsHitlRequests } from "#harness/hitl/view.js";
import { queuedInput, storedProjection } from "#harness/session-machine/view.js";
import { sessionWait } from "#kernel/wait.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";

export function isSessionStateIdleForHandoff(input: {
  readonly sessionState: DurableSessionState;
}): boolean {
  const { state } = readDurableSession(input.sessionState);
  const continuations = workflowToolContinuations(state);
  if (holdsHitlRequests(state)) return false;
  const projection = storedProjection(state);
  return (
    sessionWait(
      {
        activeTurnId: activeTurnIdOf(projection),
        hasQueuedTurnInput: queuedInput(state) !== undefined,
        hasOtherPersonWait: openInteractions(projection.view).length > 0,
        ownOpenRequestIds: new Set(),
        taskCallIds: [],
        tables: projection.view,
      },
      0,
      continuations,
    ).kind === "idle"
  );
}
