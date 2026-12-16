import { delivery } from "eve/events";
import { defineHook } from "eve/hooks";

import { onCustomerMessage } from "../lib/helpdesk.js";
import { extractTextFromParts, isOrderUpdateSource } from "../lib/order-updates.js";

export default defineHook({
  events: {
    async "delivery.consumed"(event, ctx) {
      const current = delivery(ctx.view, event.data.deliveryId);
      if (current?.reply) return;

      const source = current?.source;
      const sourceChannel = source && "channel" in source ? source.channel : undefined;
      if (isOrderUpdateSource(sourceChannel)) return;

      const text = extractTextFromParts(current?.parts);
      const { humanTakeover } = await onCustomerMessage({
        sessionId: ctx.session.id,
        text,
      });
      if (humanTakeover) {
        ctx.cancel("Human support specialist has taken over this conversation.");
      }
    },
  },
});
