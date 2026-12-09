import { defineHook } from "eve/hooks";

import { freehandState } from "../lib/freehand.ts";

export default defineHook({
  events: {
    "turn.started": async () => {
      freehandState.update((current) => ({
        ...current,
        startedAtMs: current.startedAtMs > 0 ? current.startedAtMs : Date.now(),
      }));
    },
    "model.settled": async (event) => {
      if (event.data.outcome !== "completed") return;
      freehandState.update((current) => ({
        ...current,
        completedSteps: current.completedSteps + 1,
      }));
    },
    "usage.recorded": async (event) => {
      const usage = event.data.usage;
      const input = usage.inputTokens ?? 0;
      const cached = usage.cacheReadTokens ?? 0;
      const output = usage.outputTokens ?? 0;
      const cost = usage.costUsd ?? 0;
      freehandState.update((current) => ({
        ...current,
        totalInputTokens: current.totalInputTokens + input,
        totalCachedTokens: current.totalCachedTokens + cached,
        totalOutputTokens: current.totalOutputTokens + output,
        totalCostUsd: current.totalCostUsd + cost,
        lastContextTokens: input > 0 ? input : current.lastContextTokens,
      }));
    },
  },
});
