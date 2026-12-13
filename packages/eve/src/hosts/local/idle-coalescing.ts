import { deliveryIdsOf } from "#hosts/fenced/actor-shared.js";
import type { PendingDelivery } from "#hosts/fenced/session-record.js";
import { ANONYMOUS_PRINCIPAL, principalOf } from "#kernel/principal.js";

export const MAX_IDLE_COALESCE_INPUTS = 16;

function isCoalescibleQueuedInput(entry: PendingDelivery): boolean {
  const primary = entry.deliveryId;
  return (
    entry.turnPolicy === "queue" &&
    entry.channelMeta === undefined &&
    (primary === undefined ||
      (entry.deliveries ?? []).some((delivery) => delivery.deliveryId === primary)) &&
    (entry.answers?.length ?? 0) === 0 &&
    (entry.runtimeActionResults?.length ?? 0) === 0 &&
    (entry.authorizationCallbacks?.length ?? 0) === 0
  );
}

export function idleCoalesceCount(
  pendingInputs: readonly PendingDelivery[],
  takenIds: ReadonlySet<string>,
): number {
  let count = 0;
  let principal: string | undefined;
  for (const next of pendingInputs) {
    if (count >= MAX_IDLE_COALESCE_INPUTS) break;
    if (deliveryIdsOf(next).some((id) => takenIds.has(id))) break;
    if (!isCoalescibleQueuedInput(next)) break;
    const key = principalOf(next.auth);
    if (count === 0) principal = key;
    else if (principal === ANONYMOUS_PRINCIPAL || key !== principal) break;
    count += 1;
  }
  return count;
}
