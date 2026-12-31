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
  const payload = await ctx.memo(["multi-01", ctx.session.id], () =>
    buildMemoPayload("multi-01", 0),
  );
  return {
    accounts_list: makeCatalogTool("accounts_list", payload.summaryTag),
    accounts_read: makeCatalogTool("accounts_read", payload.summaryTag),
  };
});
