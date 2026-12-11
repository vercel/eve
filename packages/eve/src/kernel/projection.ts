import type { SessionEvent } from "#protocol/session-event.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { foldSession, type SessionProjection } from "#protocol/session-projection.js";
import { cowCopyView, foldLine } from "#protocol/session-projection/fold.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";

export const SESSION_PROJECTION_STATE_KEY = SESSION_STATE_KEYS.sessionProjection;

export function advanceProjection(
  projection: SessionProjection,
  line: StoredLine,
  position: number,
  events: readonly SessionEvent[],
): SessionProjection {
  if (position < projection.view.position) return projection;
  let nextView = projection.view;
  if ("facts" in line) {
    nextView = cowCopyView(nextView);
    foldLine(nextView, line, position, { retention: "operational" });
  } else {
    nextView = { ...nextView, position: Math.max(nextView.position, position + 1) };
  }
  return foldSession({ ...projection, view: nextView }, events);
}

export function saveProjection<T extends { readonly state?: Record<string, unknown> }>(
  session: T,
  projection: SessionProjection,
): T {
  return { ...session, state: { ...session.state, [SESSION_PROJECTION_STATE_KEY]: projection } };
}
