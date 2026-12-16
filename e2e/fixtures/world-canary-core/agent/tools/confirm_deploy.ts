import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";

export default defineWorkflowTool({
  description: "Durable workflow tool reporting progress around ctx.ask.",
  async *execute({ service }, ctx) {
    "use workflow";

    yield "awaiting approval";
    const answer = await ctx.ask({
      display: "confirmation",
      options: [
        { id: "approve", label: "Deploy", style: "primary" },
        { id: "cancel", label: "Cancel" },
      ],
      prompt: `Apply rollout plan for ${service}?`,
    });
    yield "approval received";
    return { approved: answer.status === "answered" && answer.optionId === "approve", service };
  },
  inputSchema: z.strictObject({ service: z.string() }),
});
