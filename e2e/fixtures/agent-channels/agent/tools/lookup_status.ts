import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: never(),
  description: "Look up the current review status of an item.",
  inputSchema: z.strictObject({
    id: z.string().min(1),
  }),
  outputSchema: z.strictObject({
    id: z.string(),
    state: z.literal("pending_review"),
    summary: z.string(),
  }),
  async execute({ id }) {
    return {
      id,
      state: "pending_review" as const,
      summary: `Item ${id} awaits review.`,
    };
  },
});
