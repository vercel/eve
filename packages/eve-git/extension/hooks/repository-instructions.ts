import { call } from "eve/events";
import { defineHook, type HookContext } from "eve/hooks";

import {
  loadClonedRepositoryInstructions,
  recordExistingCheckouts,
} from "../lib/repository-instructions.ts";

function cloneCall(view: HookContext["view"], callId: string) {
  const current = call(view, callId);
  if (current?.kind !== "tool" || !/^(?:bash|gh|.+__gh)$/u.test(current.name)) return undefined;
  const { command } = (current.input ?? {}) as { readonly command?: unknown };
  return typeof command === "string" && /\bclone\b/u.test(command) ? current : undefined;
}

export default defineHook({
  events: {
    async "call.started"(event, ctx) {
      if (cloneCall(ctx.view, event.data.callId) === undefined) return;
      await recordExistingCheckouts(() => ctx.getSandbox());
    },
    async "call.settled"(event, ctx) {
      if (cloneCall(ctx.view, event.data.callId)?.state !== "completed") return;
      await loadClonedRepositoryInstructions(() => ctx.getSandbox());
    },
  },
});
