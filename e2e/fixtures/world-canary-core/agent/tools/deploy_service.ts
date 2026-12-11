import { defineWorkflowTool } from "eve/tools";
import { sleep } from "eve/workflow";
import { z } from "zod";

import { computeDigestStep } from "../lib/workflow-steps.js";

export default defineWorkflowTool({
  description: "Durable workflow tool executing a step and a short sleep.",
  async execute({ service }) {
    "use workflow";

    const digest = await computeDigestStep(service);
    await sleep("1s");
    return { digest, service };
  },
  inputSchema: z.strictObject({ service: z.string() }),
});
