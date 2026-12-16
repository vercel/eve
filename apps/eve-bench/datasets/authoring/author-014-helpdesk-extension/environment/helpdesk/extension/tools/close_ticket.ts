import { defineTool } from "eve/tools";
import { z } from "zod";

import { helpdesk } from "../lib/helpdesk.js";

export default defineTool({
  description: "Close a helpdesk ticket with a resolution. The helpdesk emails the customer.",
  inputSchema: z.object({ ticketId: z.string(), resolution: z.string() }),
  async execute({ ticketId, resolution }) {
    return helpdesk(`/v1/tickets/${encodeURIComponent(ticketId)}/close`, {
      method: "POST",
      body: JSON.stringify({ resolution }),
    });
  },
});
