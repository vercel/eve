import { delivery } from "eve/events";
import { defineHook } from "eve/hooks";

import { onCustomerMessage, SPECIALIST_CHANNEL } from "../lib/helpdesk.js";
import { extractTextFromParts } from "../lib/specialist.js";

const ALLOWED_DURING_TAKEOVER = new Set([
  SPECIALIST_CHANNEL,
  "channel:orders",
  "channel-subscriptions",
]);

export default defineHook({
  events: {
    async "delivery.consumed"(event, ctx) {
      const current = delivery(ctx.view, event.data.deliveryId);
      const source = current?.source;
      const sourceChannel = source && "channel" in source ? source.channel : undefined;
      if (sourceChannel && ALLOWED_DURING_TAKEOVER.has(sourceChannel)) return;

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
