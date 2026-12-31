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
  const payload = await ctx.memo(["multi-02", ctx.session.id], () =>
    buildMemoPayload("multi-02", 0),
  );
  return {
    contacts_list: makeCatalogTool("contacts_list", payload.summaryTag),
    contacts_merge: makeCatalogTool("contacts_merge", payload.summaryTag),
    contacts_read: makeCatalogTool("contacts_read", payload.summaryTag),
  };
});
