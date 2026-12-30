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
  const payload = await ctx.memo(["toggle-02", ctx.session.id], () =>
    buildMemoPayload("toggle-02", 0),
  );
  return {
    export_csv: makeCatalogTool("export_csv", payload.summaryTag),
    export_json: makeCatalogTool("export_json", payload.summaryTag),
    export_status: makeCatalogTool("export_status", payload.summaryTag),
  };
});
