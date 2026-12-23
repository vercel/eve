import { INTERACTION_EXPIRED_REASON } from "#harness/approval-outcome.js";
import { earliestInteractionDeadline, parseInteractionExpiresAt } from "#kernel/wait.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { ownOpenRequestIds, type SessionView } from "#harness/session-machine/view.js";

export { earliestInteractionDeadline, INTERACTION_EXPIRED_REASON, parseInteractionExpiresAt };

export function isInteractionExpired(
  row: Pick<InteractionRow, "request" | "status">,
  now: number,
): boolean {
  if (row.status !== "open") return false;
  const expiresAt = parseInteractionExpiresAt(row.request.expiresAt);
  return expiresAt !== undefined && !(expiresAt > now);
}

export function interactionDeadline(
  view: Omit<SessionView, "turn">,
  extraIds?: Iterable<string>,
): number | undefined {
  return earliestInteractionDeadline(view.projection.view, ownOpenRequestIds(view), extraIds);
}
