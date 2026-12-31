import { defineDynamic } from "eve/tools";

import {
  buildMemoPayload,
  detectScenarioFromMessages,
  makeCatalogTool,
  SCENARIO_CATALOG,
} from "../lib/scenarios";

const DEFERRED_CATALOG_COUNT = 40;

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  if (detectScenarioFromMessages(messages) !== SCENARIO_CATALOG) return null;

  const payload = await ctx.memo(["catalog-deferred", ctx.session.id], () =>
    buildMemoPayload("catalog-deferred", 0),
  );

  return Object.fromEntries(
    Array.from({ length: DEFERRED_CATALOG_COUNT }, (_, index) => {
      const name = `catalog_deferred_${String(index + 1).padStart(3, "0")}`;
      return [name, makeCatalogTool(name, payload.summaryTag, { deferred: true })];
    }),
  );
});
