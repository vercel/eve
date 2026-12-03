import { e2eSubagentConfig } from "@eve-e2e/config";
import { defineAgent, defineDynamic } from "eve";

import { LATENCY_MS, sleep } from "../../lib/fixture";

const mockMode = process.env.EVE_E2E_MODEL === "mock";

// Dynamic subagent resolved per session via ctx.memo (uses a serializable model id in mock mode).
export default defineDynamic(async (ctx) => {
  await ctx.memo(["policy-checker-subagent", ctx.session.id], async () => {
    await sleep(LATENCY_MS.dynamicSubagent);
    return true;
  });
  return defineAgent({
    description: "Checks tenant compliance and retention policies before risky account changes.",
    model: mockMode
      ? "eve-mock/policy-checker"
      : e2eSubagentConfig({ mock: "Policy check passed." }).model,
    modelContextWindowTokens: 1_000_000,
    tool: "deferred",
  });
});
