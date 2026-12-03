import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

import { LATENCY_MS, sleep } from "./lib/fixture";
import { respondAsSupportAgent } from "./lib/mock";

const { experimental, model, modelContextWindowTokens } = e2eAgentConfig({
  mock: respondAsSupportAgent,
});

export default defineAgent({
  ...(experimental === undefined ? {} : { experimental }),
  // Dynamic model selection, memoized per session so model routing runs once per session.
  model: defineDynamic(async (ctx) => {
    await ctx.memo(["model-tier", ctx.session.id], async () => {
      await sleep(LATENCY_MS.modelRoute);
      return "standard";
    });
    return modelContextWindowTokens === undefined ? { model } : { model, modelContextWindowTokens };
  }),
});
