import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export const REACTIONS_STATE_KEY = "eve.reactions";

export interface SessionEndRequest {
  readonly hook: string;
}

export interface PendingContinuationPayload {
  readonly auth?: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly message?: MessageContent;
}

export interface PendingContinuationDelivery {
  readonly auth?: SessionAuthContext | null;
  readonly deliveryMetadata?: readonly {
    readonly channelKind?: string;
    readonly channelName?: string;
    readonly deliveryId?: string;
    readonly hook?: string;
  }[];
  readonly idempotencyKey?: string;
  readonly payloads: readonly PendingContinuationPayload[];
  readonly principalPolicy?: "match" | "retain";
  readonly steeredBy?: readonly SessionAuthContext[];
  readonly turnPolicy?: "steer" | "queue";
}

interface StoredReactionsContinuation {
  readonly continuation?: {
    readonly delivery: PendingContinuationDelivery;
    readonly turnId: string;
  };
  readonly sessionEnd?: SessionEndRequest;
}

export function continuationKey(sessionId: string, turnId: string): string {
  return `${sessionId}:continue:${turnId}`;
}

export function pendingContinuationDelivery(
  serializedContext: Readonly<Record<string, unknown>>,
  latestTurnId: string | undefined,
): PendingContinuationDelivery | undefined {
  const state = serializedContext[REACTIONS_STATE_KEY] as StoredReactionsContinuation | undefined;
  if (state?.sessionEnd !== undefined) return undefined;
  return latestTurnId !== undefined && state?.continuation?.turnId === latestTurnId
    ? state.continuation.delivery
    : undefined;
}

export function pendingSessionEnd(
  serializedContext: Readonly<Record<string, unknown>>,
): SessionEndRequest | undefined {
  const state = serializedContext[REACTIONS_STATE_KEY] as StoredReactionsContinuation | undefined;
  return state?.sessionEnd;
}
