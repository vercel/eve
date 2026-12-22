import { call } from "eve/events";
import { defineHook } from "eve/hooks";

import { loadClonedRepositoryInstructions } from "../lib/repository-instructions.ts";

export default defineHook({
  events: {
    async "call.settled"(event, ctx) {
      const settled = call(ctx.view, event.data.callId);
      if (settled?.kind !== "tool" || settled.state !== "completed") return;
      if (!/^(?:bash|gh|.+__gh)$/u.test(settled.name)) return;
      const { command } = (settled.input ?? {}) as { readonly command?: unknown };
      if (typeof command !== "string" || !/\bclone\b/u.test(command)) return;
      await loadClonedRepositoryInstructions(() => ctx.getSandbox());
    },
  },
});
