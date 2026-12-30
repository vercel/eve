import { defineDynamic } from "eve/tools";

import {
  ASYNC_SIMULATED_DELAY_MS,
  buildMemoPayload,
  detectScenarioFromMessages,
  makeCatalogTool,
  memoEpochFromMessages,
  SCENARIO_CATALOG,
  SCENARIO_MEMORY,
  sleepMs,
} from "../lib/scenarios";

const DIRECT_CATALOG_COUNT = 140;

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  const scenario = detectScenarioFromMessages(messages);

  if (scenario === SCENARIO_MEMORY) {
    await sleepMs(ASYNC_SIMULATED_DELAY_MS);
    return {
      workspace_async_01: makeCatalogTool("workspace_async_01", "memory-async"),
      workspace_async_02: makeCatalogTool("workspace_async_02", "memory-async"),
      workspace_async_03: makeCatalogTool("workspace_async_03", "memory-async"),
    };
  }

  if (scenario !== SCENARIO_CATALOG) return null;

  const sessionPayload = await ctx.memo(["catalog-direct-session", ctx.session.id], () =>
    buildMemoPayload("catalog-direct", 0),
  );
  const epoch = memoEpochFromMessages(messages);
  const epochPayload = await ctx.memo(["catalog-direct-epoch", epoch], () =>
    buildMemoPayload("catalog-direct-epoch", epoch),
  );

  return Object.fromEntries(
    Array.from({ length: DIRECT_CATALOG_COUNT }, (_, index) => {
      const name = `catalog_direct_${String(index + 1).padStart(3, "0")}`;
      const tag = index % 3 === 0 ? epochPayload.summaryTag : sessionPayload.summaryTag;
      return [name, makeCatalogTool(name, tag)];
    }),
  );
});
