import type { SessionEvent } from "#protocol/session-event.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { foldSession, type SessionProjection } from "#protocol/session-projection.js";
import { copyView, foldLine } from "#protocol/session-projection/fold.js";
import type { SESSION_STATE_KEYS } from "#kernel/session-state.js";

export const SESSION_PROJECTION_STATE_KEY: typeof SESSION_STATE_KEYS.sessionProjection =
  "eve.harness.sessionProjection";

export function advanceProjection(
  projection: SessionProjection,
  line: StoredLine,
  position: number,
  events: readonly SessionEvent[],
): SessionProjection {
  if (position < projection.view.position) return projection;
  const nextView =
    "facts" in line
      ? (() => {
          const copy = copyView(projection.view);
          foldLine(copy, line, position, { retention: "operational" });
          return copy;
        })()
      : { ...projection.view, position: Math.max(projection.view.position, position + 1) };
  return foldSession({ ...projection, view: nextView }, events);
}

export function saveProjection<T extends { readonly state?: Record<string, unknown> }>(
  session: T,
  projection: SessionProjection,
): T {
  return { ...session, state: { ...session.state, [SESSION_PROJECTION_STATE_KEY]: projection } };
}
