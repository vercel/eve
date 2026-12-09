import { defineTool } from "eve/tools";
import { z } from "zod";

import { LATENCY_MS, sleep } from "../lib/fixture";

// The model reaches this one over the loopback MCP connection (tickets__get_ticket), the way it
// would reach a ticket system's own MCP server.
export default defineTool({
  description: "Read the customer's open support ticket.",
  inputSchema: z.object({ accountId: z.string() }),
  async execute({ accountId }) {
    await sleep(LATENCY_MS.getTicket);
    return { accountId, priority: "normal", status: "open", ticketId: `T-${accountId}` };
  },
});
