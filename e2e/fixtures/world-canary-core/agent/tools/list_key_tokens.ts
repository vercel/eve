import { defineWorkflowTool } from "eve/tools";
import { createHook } from "eve/workflow";
import { z } from "zod";

import { listKeyTokensStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  description:
    "Open one subscription key hook and one unrelated hook, then list subscription key tokens from the hosted Workflow backend.",
  async execute({ marker }) {
    "use workflow";

    const keyToken = `eve:subscription-key:connection:${marker}:key`;
    using key = createHook({ token: keyToken });
    using unrelated = createHook({ token: `canary-unrelated:${marker}` });
    await key.getConflict();
    await unrelated.getConflict();
    const listed = await listKeyTokensStep(marker);
    return { keyToken, matching: listed.matching, total: listed.total };
  },
  inputSchema: z.strictObject({ marker: z.string() }),
});
