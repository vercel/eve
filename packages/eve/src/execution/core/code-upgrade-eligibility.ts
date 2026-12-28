import { sessionView } from "#harness/session-machine/commit.js";
import {
  detachedContinuations,
  foregroundContinuations,
  ownOpenRequestIds,
  runtimeWait,
  storedProjection,
} from "#harness/session-machine/view.js";
import type { SessionStateMap } from "#harness/types.js";
import { holdingDetachedTaskIds } from "#kernel/continuation.js";
import { canUpgradeSession } from "#kernel/upgrade.js";
import { sessionWait, type WaitFacts } from "#kernel/wait.js";
import { activeTurnIdOf, type SessionProjection } from "#protocol/session-projection.js";
import { hasWakingTurnInput } from "#shared/client-context.js";

function eligibilityWaitFacts(
  view: ReturnType<typeof sessionView>,
  state: SessionStateMap | undefined,
): WaitFacts {
  return {
    activeTurnId: activeTurnIdOf(view.projection),
    hasQueuedTurnInput: hasWakingTurnInput(view.turn.queued),
    hasOtherPersonWait: view.signIns.length > 0,
    ownOpenRequestIds: ownOpenRequestIds(view),
    taskCallIds: runtimeWait(state)?.callIds ?? [],
    tables: view.projection.view,
  };
}

export function isSessionStateEligibleForUpgrade(
  state: SessionStateMap | undefined,
  now: number,
  projection: SessionProjection = storedProjection(state),
): boolean {
  const view = sessionView(projection, state);
  const detached = detachedContinuations(state);
  const continuations = [...foregroundContinuations(state), ...detached];
  const wait = sessionWait(eligibilityWaitFacts(view, state), now, continuations);
  return canUpgradeSession(wait, holdingDetachedTaskIds(detached).length > 0);
}
