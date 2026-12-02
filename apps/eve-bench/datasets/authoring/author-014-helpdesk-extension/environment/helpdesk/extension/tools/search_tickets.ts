import { defineTool } from "eve/tools";
import { z } from "zod";

import { helpdesk, queuePath } from "../lib/helpdesk.js";

export default defineTool({
  description: "Search the helpdesk queue's tickets by keyword.",
  inputSchema: z.object({ query: z.string() }),
  async execute({ query }) {
    return helpdesk(`${queuePath("/tickets")}?q=${encodeURIComponent(query)}`);
  },
});
