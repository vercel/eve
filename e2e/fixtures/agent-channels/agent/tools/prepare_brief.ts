import { defineWorkflowTool } from "eve/tools";
import { createHook, FatalError, sleep } from "eve/workflow";
import { z } from "zod";

import { BRIEF_TASK_LABEL, briefHookToken } from "../lib/turn-state";

export default defineWorkflowTool({
  description: "Prepare a rollout brief in the background for Alice and Bob's release checklist.",
  inputSchema: z.strictObject({
    gateKey: z.string().min(1).max(128),
    secretNotes: z.string(),
  }),
  label: { start: () => BRIEF_TASK_LABEL },
  async task({ gateKey, secretNotes }) {
    "use workflow";
    using gate = createHook<string>({ token: briefHookToken(gateKey) });
    const signOff = await Promise.race([
      gate,
      sleep("2m").then(() => {
        throw new FatalError("Brief gate was not released within two minutes.");
      }),
    ]);
    return {
      brief: `READY:${signOff}`,
      notesLength: secretNotes.length,
    };
  },
});
