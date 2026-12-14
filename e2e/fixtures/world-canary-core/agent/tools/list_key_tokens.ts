import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { listKeyTokensStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  description:
    "List subscription key tokens from the hosted Workflow backend for a few seconds and report whether the service accepted the page size.",
  async execute() {
    "use workflow";

    return await listKeyTokensStep();
  },
  inputSchema: z.strictObject({}),
});
