import { defineDynamic } from "eve/tools";

import {
  buildMemoPayload,
  detectScenarioFromMessages,
  makeCatalogTool,
  SCENARIO_CATALOG,
} from "../lib/scenarios";

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  if (detectScenarioFromMessages(messages) !== SCENARIO_CATALOG) return null;
  const payload = await ctx.memo(["single-01", ctx.session.id], () =>
    buildMemoPayload("single-01", 0),
  );
  return makeCatalogTool("dyn-single-01", payload.summaryTag);
});
