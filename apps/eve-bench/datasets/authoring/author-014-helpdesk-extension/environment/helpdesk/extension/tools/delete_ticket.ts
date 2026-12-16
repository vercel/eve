import { defineTool } from "eve/tools";
import { z } from "zod";

import { helpdesk } from "../lib/helpdesk.js";

export default defineTool({
  description: "Permanently delete a helpdesk ticket.",
  inputSchema: z.object({ ticketId: z.string() }),
  async execute({ ticketId }) {
    return helpdesk(`/v1/tickets/${encodeURIComponent(ticketId)}`, { method: "DELETE" });
  },
});
