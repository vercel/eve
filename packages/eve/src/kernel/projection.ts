import type { SessionEvent } from "#protocol/session-event.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import { foldSession, type SessionProjection } from "#protocol/session-projection.js";
import { copyView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionView as PublicSessionView } from "#protocol/session-projection/tables.js";
import { checksSessionEvents } from "#shared/dev-checks.js";

export const SESSION_PROJECTION_STATE_KEY = "eve.harness.sessionProjection";

export function checkFoldedLine(view: PublicSessionView, line: StoredLine, position: number): void {
  if (!checksSessionEvents() || !("facts" in line)) return;
  const starts = (line.facts[0] as SessionEvent | undefined)?.type === "session.started";
  const seed =
    view.session.status === "new" && !starts
      ? { ...view, session: { ...view.session, status: "open" as const } }
      : view;
  const violations = createStreamChecker({ seed }).check(line, position);
  if (violations.length === 0) return;
  throw new Error(
    `Session event contract: ${violations
      .map(
        (violation) =>
          `${violation.rule} at ${violation.position}:${violation.index ?? "progress"}: ${violation.message}`,
      )
      .join("; ")}`,
  );
}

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

export function foldEvents(
  projection: SessionProjection,
  events: readonly SessionEvent[],
  timestamp: string = new Date().toISOString(),
): SessionProjection {
  let current = projection;
  for (const line of linesOf(events, timestamp)) {
    const lineEvents = "facts" in line ? line.facts : [line.progress];
    const position = current.view.position;
    checkFoldedLine(current.view, line, position);
    current = advanceProjection(current, line, position, lineEvents);
  }
  return current;
}

export function saveProjection<T extends { readonly state?: Record<string, unknown> }>(
  session: T,
  projection: SessionProjection,
): T {
  return { ...session, state: { ...session.state, [SESSION_PROJECTION_STATE_KEY]: projection } };
}
