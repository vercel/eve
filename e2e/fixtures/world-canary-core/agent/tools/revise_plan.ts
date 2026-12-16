import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { revisePlanStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  description: "Resumable workflow task preserving revisions across taskId continuations.",
  inputSchema: z.strictObject({ request: z.string() }),
  async serve(receive, ctx) {
    "use workflow";

    const revisions: string[] = [];
    for (;;) {
      const { abortSignal, input } = await receive();
      try {
        revisions.push(await revisePlanStep(input.request));
        ctx.reply({ revisions: [...revisions] });
      } catch (error) {
        if (!abortSignal.aborted) throw error;
      }
    }
  },
});
