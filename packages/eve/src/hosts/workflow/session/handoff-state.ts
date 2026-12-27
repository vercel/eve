import { readDurableSession } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionCheckpoint } from "#execution/session/checkpoint.js";
import { readWorkflowToolContinuations } from "#execution/tools/workflow/continuation-state.js";
import { holdsHitlRequests } from "#harness/hitl/view.js";
import { queuedInput, storedProjection } from "#harness/session-machine/view.js";
import { sessionWait } from "#kernel/wait.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";

export function validateCheckpointTimeout(
  checkpoint: Pick<SessionCheckpoint, "sessionTimeoutMs">,
): string | undefined {
  const timeout = checkpoint.sessionTimeoutMs;
  if (
    timeout !== false &&
    (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)
  ) {
    return "Session checkpoint contains an invalid timeout duration.";
  }
  return undefined;
}

export function validateCheckpointIdleState(
  checkpoint: Pick<SessionCheckpoint, "sessionState">,
): string | undefined {
  readDurableSession(checkpoint.sessionState);
  if (!isSessionStateIdleForHandoff(checkpoint)) {
    return "Session checkpoint contains pending work and cannot be handed off.";
  }
  return undefined;
}

export function isSessionStateIdleForHandoff(input: {
  readonly sessionState: DurableSessionState;
}): boolean {
  const { state } = readDurableSession(input.sessionState);
  const { foreground } = readWorkflowToolContinuations(state);
  const continuations = foreground.map(({ continuation: { state: _s, ...summary } }) => summary);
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
