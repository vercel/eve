import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { matchSignIns } from "#harness/session-machine/transitions.js";
import type { SessionStateMap } from "#harness/types.js";
import type { SessionProjection } from "#protocol/session-projection.js";

export function applyMatchedSignIns<T extends { readonly state?: SessionStateMap }>(
  session: T,
  projection: SessionProjection,
  attemptIds: readonly string[],
): T {
  const view = sessionView(projection, session.state);
  const transition = matchSignIns(view, { attemptIds });
  if (transition.events.length !== 0) {
    throw new Error("matchSignIns must not emit events.");
  }
  return saveTransition(session, transition);
}
