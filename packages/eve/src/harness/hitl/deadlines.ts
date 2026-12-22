import { earliestInteractionDeadline, parseInteractionExpiresAt } from "#kernel/wait.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { ownOpenRequestIds, type SessionView } from "#harness/session-machine/view.js";

export { earliestInteractionDeadline, parseInteractionExpiresAt };

export function interactionExpiresAt(
  now: number,
  timeoutMs: number | false | undefined,
  existing?: string,
): string | undefined {
  if (typeof timeoutMs !== "number") return undefined;
  let deadline = now + timeoutMs;
  const parsed = parseInteractionExpiresAt(existing);
  if (parsed !== undefined && parsed > now && parsed < deadline) deadline = parsed;
  return new Date(deadline).toISOString();
}

export function withInteractionExpiresAt(
  request: InteractionRequest,
  now: number,
  timeoutMs: number | false | undefined,
): InteractionRequest {
  const expiresAt = interactionExpiresAt(
    now,
    timeoutMs,
    request.expiresAt ?? request.signIn?.expiresAt,
  );
  return expiresAt === undefined ? request : { ...request, expiresAt };
}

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
