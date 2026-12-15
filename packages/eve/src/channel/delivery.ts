import { StreamDelivery } from "#client/delivery.js";
import { deliveryEvents } from "#client/delivery-events.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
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
  options: {
    readonly follow?: boolean;
    readonly onEvent?: (event: SessionStreamEvent) => void;
    readonly startIndex?: number;
  } = {},
): Delivery {
  if (result.status !== "accepted" && result.status !== "reset") {
    throw new SessionNotActiveError();
  }
  const attached = (result as { readonly [RESOLVED_DELIVERY]?: Delivery })[RESOLVED_DELIVERY];
  if (attached !== undefined) return attached;
  const sessionId = result.status === "reset" ? result.previousSessionId : result.sessionId;
  const { onEvent, ...streamOptions } = options;
  return new StreamDelivery({
    inbox: "inbox" in result ? result.inbox : undefined,
    sessionId,
    deliveryId,
    createStream: async function* (read) {
      const stream = await runtime.getEventStream(sessionId, {
        ...streamOptions,
        signal: read?.signal,
      });
      if (onEvent === undefined) {
        yield* deliveryEvents(stream, deliveryId, read?.signal);
        return;
      }
      for await (const event of deliveryEvents(stream, deliveryId, read?.signal, onEvent)) {
        onEvent(event);
        yield event;
      }
    },
  });
}
