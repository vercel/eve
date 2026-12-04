import { defineAgent, defineDynamic } from "eve";
import { mockModel } from "eve/evals";
import { deliveries } from "eve/events";

import { isSessionUnderHumanTakeover, SPECIALIST_CHANNEL } from "./lib/helpdesk.js";
import {
  extractTextFromParts,
  parseOrderUpdatePrompt,
  parseSpecialistPrompt,
} from "./lib/specialist.js";

const DEFAULT_MODEL = "anthropic/claude-sonnet-5";

function mechanicalRelayModel(id: string, text: string) {
  return {
    model: mockModel({
      modelId: id,
      provider: "fieldmade",
      respond: text,
    }),
    modelContextWindowTokens: 1_000_000,
  };
}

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
        return mechanicalRelayModel("human-specialist", verbatim);
      }
    }

    if (sourceChannel === "channel-subscriptions" || sourceChannel === "channel:orders") {
      const update = parseOrderUpdatePrompt(text);
      if (update !== null) {
        const takenOver = await ctx.memo(["takeover", turnId], () =>
          isSessionUnderHumanTakeover(ctx.session.id),
        );
        if (takenOver) {
          return mechanicalRelayModel("order-update", update.mechanicalMessage);
        }
      }
    }

    return DEFAULT_MODEL;
  }),
});
