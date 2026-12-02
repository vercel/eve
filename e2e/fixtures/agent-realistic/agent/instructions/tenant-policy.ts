import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";

import { LATENCY_MS, sleep } from "../lib/fixture";

// A system instruction from the tenant's policy service, fetched once per session.
export default defineDynamic(async (ctx) => {
  const policy = await ctx.memo(["tenant-policy", ctx.session.id], async () => {
    await sleep(LATENCY_MS.tenantPolicy);
    return "Tenant policy: refunds over $500 need a manager; never share another account's data.";
  });
  return defineInstructions({ content: policy });
});
