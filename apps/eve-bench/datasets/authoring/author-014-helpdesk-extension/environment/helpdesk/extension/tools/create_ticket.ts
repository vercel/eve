import { defineTool } from "eve/tools";
import { z } from "zod";

import { helpdesk, queuePath } from "../lib/helpdesk.js";

export default defineTool({
  description: "Open a new helpdesk ticket in the queue for a customer.",
  inputSchema: z.object({
    customerEmail: z.string().email(),
    subject: z.string(),
    body: z.string(),
  }),
  async execute(input) {
    return (await helpdesk(queuePath("/tickets"), {
      method: "POST",
      body: JSON.stringify(input),
    })) as { id: string; queue: string; status: string };
  },
});
