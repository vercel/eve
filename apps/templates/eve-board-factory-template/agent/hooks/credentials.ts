import { defineHook } from "eve/hooks";
import { threadOf } from "../lib/board.ts";
import { give } from "../lib/credentials.ts";

// Fresh tokens in the sandbox's network policy at every turn's start, and rechecked on every
// consumed delivery so credentials always match the latest triggering message before a model call.
export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      const thread = threadOf(ctx.session);
      if (thread) await give(ctx, thread, { force: true });
    },
    async "delivery.consumed"(_event, ctx) {
      const thread = threadOf(ctx.session);
      if (thread) await give(ctx, thread);
    },
  },
});
