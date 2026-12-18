import { defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { escalateTicket } from "../lib/escalate";

// Durable workflow tool running multiple "use step" calls and a workflow sleep.
export default defineWorkflowTool({
  description: "Escalate a support ticket durably across collection and filing steps.",
  inputSchema: z.object({ accountId: z.string(), ticketId: z.string() }),
  execute: escalateTicket,
});
