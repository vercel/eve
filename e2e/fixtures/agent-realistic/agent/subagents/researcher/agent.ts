import { e2eSubagentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";
import { defineDynamic } from "eve/models";

import { LATENCY_MS, sleep } from "../../lib/fixture";
import { respondAsResearcher } from "../../lib/mock";

const { model, modelContextWindowTokens } = e2eSubagentConfig({ mock: respondAsResearcher });

export default defineAgent({
  description: "Researches a support topic in the product docs and reports what it finds.",
  model: defineDynamic(async (ctx) => {
    await ctx.memo(["researcher-model", ctx.session.id], async () => {
      await sleep(LATENCY_MS.modelRoute);
      return "standard";
    });
    return modelContextWindowTokens === undefined ? { model } : { model, modelContextWindowTokens };
  }),
});
