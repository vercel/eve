import { call } from "eve/events";
import { defineHook, type HookDefinition } from "eve/hooks";

// Observes every settled tool call and turn, exercising hook dispatch on the hot path.
const hook: HookDefinition = defineHook({
  events: {
    "call.settled"(event, ctx) {
      const settled = call(ctx.view, event.data.callId);
      if (settled === undefined) {
        throw new Error(`Expected settled call ${event.data.callId} in session view.`);
      }
    },
    "turn.settled"(event) {
      if (event.data.outcome.length === 0) {
        throw new Error("Expected turn.settled outcome.");
      }
    },
  },
});

export default hook;
