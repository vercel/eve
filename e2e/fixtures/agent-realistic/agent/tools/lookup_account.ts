import { defineTool } from "eve/tools";
import { z } from "zod";

import { LATENCY_MS, sleep } from "../lib/fixture";

export default defineTool({
  description: "Look up a customer account's plan and status in the CRM.",
  inputSchema: z.object({ accountId: z.string() }),
  async execute({ accountId }) {
    await sleep(LATENCY_MS.lookupAccount);
    return { accountId, plan: "team", seats: 12, status: "active" };
  },
});
