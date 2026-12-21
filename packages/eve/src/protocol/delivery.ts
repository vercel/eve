/** The data-only part of an accepted command, carried across an HTTP or workflow boundary. */
export interface DeliveryReceipt {
  readonly sessionId: string;
  readonly deliveryId: string;
  /** Opaque value to store with the session state; see `ClientSessionState.inbox`. */
  readonly inbox?: string;
}

export interface DeliveryResponse {
  readonly ok: true;
  readonly sessionId: string;
  readonly deliveryId: string;
}

export function parseDeliveryResponse(payload: unknown): DeliveryResponse | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (
    record.ok !== true ||
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    typeof record.deliveryId !== "string" ||
    record.deliveryId.length === 0
  ) {
    return undefined;
  }
  return {
    ok: true,
    sessionId: record.sessionId,
    deliveryId: record.deliveryId,
  };
}
