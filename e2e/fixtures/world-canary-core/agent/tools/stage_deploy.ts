import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { stagePlanStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  description: "Background workflow task staging a deploy plan.",
  inputSchema: z.strictObject({ service: z.string() }),
  async task({ service }) {
    "use workflow";

    return await stagePlanStep(service);
  },
});
