import { defineDynamic } from "eve/tools";

import {
  buildMemoPayload,
  detectScenarioFromMessages,
  makeCatalogTool,
  memoEpochFromMessages,
  SCENARIO_CATALOG,
} from "../lib/scenarios";

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  if (detectScenarioFromMessages(messages) !== SCENARIO_CATALOG) return null;
  const epoch = memoEpochFromMessages(messages);
  const payload = await ctx.memo(["multi-03", epoch], () => buildMemoPayload("multi-03", epoch));
  return {
    deals_forecast: makeCatalogTool("deals_forecast", payload.summaryTag),
    deals_list: makeCatalogTool("deals_list", payload.summaryTag),
  };
});
