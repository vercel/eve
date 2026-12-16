import { defineWorkflowTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

import { computeDigestStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  approval: always(),
  description: "Approval-gated durable workflow tool.",
  async execute({ service }) {
    "use workflow";

    const digest = await computeDigestStep(service);
    return { approved: true, digest, service };
  },
  inputSchema: z.strictObject({ service: z.string() }),
});
