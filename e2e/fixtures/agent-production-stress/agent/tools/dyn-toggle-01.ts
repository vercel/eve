import { defineDynamic } from "eve/tools";

import {
  buildMemoPayload,
  detectScenarioFromMessages,
  isToggleEnabled,
  makeCatalogTool,
  SCENARIO_CATALOG,
} from "../lib/scenarios";

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  if (detectScenarioFromMessages(messages) !== SCENARIO_CATALOG) return null;
  if (!isToggleEnabled(messages)) return null;
  const payload = await ctx.memo(["toggle-01", ctx.session.id], () =>
    buildMemoPayload("toggle-01", 0),
  );
  return {
    escalation_assign: makeCatalogTool("escalation_assign", payload.summaryTag),
    escalation_close: makeCatalogTool("escalation_close", payload.summaryTag),
    escalation_open: makeCatalogTool("escalation_open", payload.summaryTag),
  };
});
