import { defineTool } from "eve/tools";
import { once } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: once(),
  description: "Approval-gated checkpoint tool exercising durable park and resume.",
  inputSchema: z.object({
    marker: z.string().describe("Approval verification marker."),
  }),
  execute(input) {
    return {
      approved: true,
      marker: input.marker,
    };
  },
});
