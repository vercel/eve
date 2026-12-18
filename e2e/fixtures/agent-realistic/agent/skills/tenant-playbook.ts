import { defineDynamic, defineSkill } from "eve/skills";

import { LATENCY_MS, sleep } from "../lib/fixture";

// Dynamic deferred skill resolved per session via ctx.memo.
export default defineDynamic(async (ctx) => {
  const tier = await ctx.memo(["tenant-playbook-tier", ctx.session.id], async () => {
    await sleep(LATENCY_MS.skill);
    return "enterprise";
  });
  return defineSkill({
    content: `# Tenant Playbook (${tier})\n\nEscalate Sev-1 billing or SSO incidents within 15 minutes.\n`,
    deferred: true,
    description: "Tenant-specific escalation playbook resolved dynamically per session.",
  });
});
