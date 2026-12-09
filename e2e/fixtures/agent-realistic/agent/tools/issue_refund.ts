import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

import { LATENCY_MS, sleep } from "../lib/fixture";

// Approval-gated tool measuring HITL pause, approval delivery, and turn resume.
export default defineTool({
  approval: always(),
  description: "Issue a billing refund for a customer invoice after approval.",
  inputSchema: z.object({ amountUsd: z.number(), invoiceId: z.string() }),
  async execute({ amountUsd, invoiceId }) {
    await sleep(LATENCY_MS.issueRefund);
    return { amountUsd, invoiceId, refunded: true };
  },
});
