import type { DeliverHookPayload } from "#channel/types.js";
import {
  continuationKey,
  pendingContinuationDelivery,
  pendingSessionEnd,
  REACTIONS_STATE_KEY,
  type SessionEndRequest,
} from "#shared/continuation.js";

export { continuationKey, pendingSessionEnd, REACTIONS_STATE_KEY, type SessionEndRequest };

export interface Continuation {
  readonly turnId: string;
  readonly delivery: DeliverHookPayload;
}

export function pendingContinuation(
  serializedContext: Readonly<Record<string, unknown>>,
  latestTurnId: string | undefined,
): DeliverHookPayload | undefined {
  return pendingContinuationDelivery(serializedContext, latestTurnId) as
    | DeliverHookPayload
    | undefined;
}
