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
  const payload = await ctx.memo(["single-04", epoch], () => buildMemoPayload("single-04", epoch));
  return makeCatalogTool("dyn-single-04", payload.summaryTag);
});
