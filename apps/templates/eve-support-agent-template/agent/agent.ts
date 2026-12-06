import { defineAgent, defineDynamic } from "eve";
import { deliveries } from "eve/events";

import { isSessionUnderHumanTakeover, SPECIALIST_CHANNEL } from "./lib/helpdesk.js";
import {
  createLiteralReplyModel,
  extractTextFromParts,
  isOrderUpdateSource,
  parseOrderUpdatePrompt,
  parseSpecialistPrompt,
} from "./lib/specialist.js";

const DEFAULT_MODEL = "anthropic/claude-sonnet-5";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic(async (ctx) => {
    const turnId = ctx.turn?.id;
    if (!turnId) return DEFAULT_MODEL;

    const turnDeliveries = deliveries(ctx.view).filter((d) => d.turnId === turnId);
    if (turnDeliveries.length !== 1) return DEFAULT_MODEL;

    const current = turnDeliveries[0];
    const source = current.source;
    const sourceChannel = source && "channel" in source ? source.channel : undefined;
    const text = extractTextFromParts(current.parts);

    if (sourceChannel === SPECIALIST_CHANNEL) {
      const verbatim = parseSpecialistPrompt(text);
      if (verbatim !== null) {
        return createLiteralReplyModel("human-specialist", verbatim);
      }
    }

    if (isOrderUpdateSource(sourceChannel)) {
      const update = parseOrderUpdatePrompt(text);
      if (update !== null) {
        const takenOver = await ctx.memo(["takeover", turnId], () =>
          isSessionUnderHumanTakeover(ctx.session.id),
        );
        if (takenOver) {
          return createLiteralReplyModel("order-update", update.mechanicalMessage);
        }
      }
    }

    return DEFAULT_MODEL;
  }),
});
