import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { LATENCY_MS, sleep } from "../lib/fixture";

// Dynamic tool resolved per session via ctx.memo (e.g. tenant-specific entitlements).
export default defineDynamic(async (ctx) => {
  const tier = await ctx.memo(["entitlements-tier", ctx.session.id], async () => {
    await sleep(LATENCY_MS.entitlements);
    return "enterprise";
  });
  return defineTool({
    description: "Check the customer's active plan entitlements and limits.",
    inputSchema: z.object({ accountId: z.string() }),
    async execute({ accountId }) {
      await sleep(LATENCY_MS.entitlements);
      return { accountId, sso: true, tier };
    },
  });
});
