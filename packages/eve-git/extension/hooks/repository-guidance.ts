import { call } from "eve/events";
import { defineHook } from "eve/hooks";

import {
  extractCompletedCloneCandidates,
  recordClonedRepository,
  resolveClonedRoot,
} from "../lib/repository-guidance.ts";

export default defineHook({
  events: {
    async "call.settled"(event, ctx) {
      const finished = call(ctx.view, event.data.callId);
      const candidates = extractCompletedCloneCandidates(finished);
      if (candidates.length === 0) return;
      try {
        const sandbox = await ctx.getSandbox();
        for (const candidate of candidates) {
          const root = await resolveClonedRoot(sandbox, candidate);
          if (root !== null) recordClonedRepository(root);
        }
      } catch {
        return;
      }
    },
  },
});
