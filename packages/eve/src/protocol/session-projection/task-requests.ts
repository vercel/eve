import { interactionOwner, openInteractions } from "#protocol/session-projection/selectors.js";
import type { InteractionRow, SessionView } from "#protocol/session-projection/tables.js";

export const unsettledResponseInteractionIds = (view: SessionView): ReadonlySet<string> =>
  new Set(
    Object.values(view.responses)
      .filter((r) => r.status !== "settled")
      .map((r) => r.interactionId),
  );

export function unansweredTaskRequests(
  view: SessionView,
  taskId: string,
  responded: ReadonlySet<string>,
): readonly InteractionRow[] {
  return openInteractions(view, { about: { taskId } }).filter((row) => {
    const waitedId = row.request.signIn?.waitsOn;
    const waited = waitedId === undefined ? undefined : view.interactions[waitedId];
    return (
      !responded.has(row.interactionId) &&
      !(waited?.status === "open" && interactionOwner(view, waited).taskId === undefined)
    );
  });
}

export function taskRequestKindsFor(
  view: SessionView,
  taskIds: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const responded = unsettledResponseInteractionIds(view);
  const kinds = new Map<string, readonly string[]>();
  for (const taskId of taskIds) {
    const unanswered = [...unansweredTaskRequests(view, taskId, responded)].sort(
      (a, b) => a.introducedAt - b.introducedAt,
    );
    if (unanswered.length > 0) {
      kinds.set(taskId, [
        ...new Set(
          unanswered.map((r) => (r.request.kind === "budget" ? "session-limit" : r.request.kind)),
        ),
      ]);
    }
  }
  return kinds;
}
