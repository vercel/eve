import type { DeliverHookPayload } from "#channel/types.js";
import type { HandoffPortalHookHandle } from "#execution/session/entry-input.js";
import { readDurableSession } from "#execution/durable-session-store.js";
import { publishSessionEvents, type SessionStepInput } from "#execution/publish-session-events.js";
import { planAdmission } from "#execution/session/delivery-facts.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { abortOrCancelPortal } from "#hosts/workflow/session-inbox/portal.js";

export async function settleDuplicateDeliveryStep(
  input: SessionStepInput & {
    readonly abortPortal?: HandoffPortalHookHandle;
    readonly delivery: DeliverHookPayload;
  },
) {
  "use step";
  const portalAbort =
    input.abortPortal === undefined
      ? undefined
      : getWorld()
          .then((world) => abortOrCancelPortal(world, input.abortPortal!))
          .catch(() => {});
  try {
    return await withSessionStateDelta(input, (state) => {
      const view = storedProjection(readDurableSession(state.sessionState).state).view;
      const { deliveries } = planAdmission({
        channelKind: "http",
        delivery: input.delivery,
        payloads: input.delivery.payloads.flatMap((payload, index) => {
          const metadata = input.delivery.deliveryMetadata?.find(
            (entry) => entry.payloadIndex === index,
          );
          return metadata !== undefined && view.deliveries[metadata.deliveryId] !== undefined
            ? []
            : [{ payload, input: undefined }];
        }),
      });
      return publishSessionEvents(state, [
        admitDeliveries(
          deliveries.map((delivery) =>
            delivery.ignored === undefined
              ? delivery
              : { ...delivery, ignored: { reason: "duplicate idempotency key" } },
          ),
        ),
      ]);
    });
  } finally {
    await portalAbort;
  }
}
