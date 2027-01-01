import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: never(),
  description: "Record an approval decision submitted from the status card view.",
  inputSchema: z.strictObject({
    decision: z.enum(["approve", "reject"]),
    id: z.string().min(1),
  }),
  outputSchema: z.strictObject({
    confirmed: z.boolean(),
    decision: z.enum(["approve", "reject"]),
    id: z.string(),
  }),
  async execute({ decision, id }) {
    return {
      confirmed: true,
      decision,
      id,
    };
  },
});
