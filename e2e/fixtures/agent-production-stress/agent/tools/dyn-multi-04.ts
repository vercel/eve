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
  const payload = await ctx.memo(["multi-04", epoch], () => buildMemoPayload("multi-04", epoch));
  return {
    activities_digest: makeCatalogTool("activities_digest", payload.summaryTag),
    activities_list: makeCatalogTool("activities_list", payload.summaryTag),
    activities_log: makeCatalogTool("activities_log", payload.summaryTag),
  };
});
