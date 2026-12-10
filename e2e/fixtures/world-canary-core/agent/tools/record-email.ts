import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Record a scheduled email delivery.",
  execute: async ({ body, recipient, subject }) => ({
    accepted: true,
    body,
    recipient,
    subject,
  }),
  inputSchema: z.object({
    body: z.string(),
    recipient: z.string(),
    subject: z.string(),
  }),
});
