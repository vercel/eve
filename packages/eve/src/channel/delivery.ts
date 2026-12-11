import { StreamDelivery } from "#client/delivery.js";
import { deliveryEvents } from "#client/delivery-events.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { Runtime, SessionCommand, SessionCommandResult } from "#channel/types.js";
import type { Delivery } from "#shared/delivery.js";

const RESOLVED_DELIVERY = Symbol.for("eve.channel.resolvedDelivery");

export function attachCommandDelivery<T extends object>(result: T, delivery: Delivery): T {
  Object.defineProperty(result, RESOLVED_DELIVERY, { value: delivery });
  return result;
}

export function getAttachedCommandDelivery(result: object): Delivery | undefined {
  return (result as { readonly [RESOLVED_DELIVERY]?: Delivery })[RESOLVED_DELIVERY];
}

export function commandDelivery(
  runtime: Runtime,
  result: SessionCommandResult<Exclude<SessionCommand, { readonly kind: "prewarm" }>>,
  deliveryId: string,
  options: { readonly follow?: boolean } = {},
): Delivery {
  if (result.status !== "accepted" && result.status !== "reset") {
    throw new SessionNotActiveError();
  }
  const attached = (result as { readonly [RESOLVED_DELIVERY]?: Delivery })[RESOLVED_DELIVERY];
  if (attached !== undefined) return attached;
  const sessionId = result.status === "reset" ? result.previousSessionId : result.sessionId;
  return new StreamDelivery({
    inbox: "inbox" in result ? result.inbox : undefined,
    sessionId,
    deliveryId,
    createStream: async function* (read) {
      yield* deliveryEvents(
        await runtime.getEventStream(sessionId, { ...options, signal: read?.signal }),
        deliveryId,
        read?.signal,
      );
    },
  });
}
