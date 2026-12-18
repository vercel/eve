import { defineTool } from "eve/tools";
import { z } from "zod";

import { LATENCY_MS, sleep } from "../lib/fixture";

// Deferred billing tool discovered via eve__search and invoked via eve__tool.
export default defineTool({
  deferred: true,
  description: "Look up a billing invoice's amount, status, and due date.",
  inputSchema: z.object({ invoiceId: z.string() }),
  async execute({ invoiceId }) {
    await sleep(LATENCY_MS.lookupInvoice);
    return { amountUsd: 240, invoiceId, status: "paid" };
  },
});
