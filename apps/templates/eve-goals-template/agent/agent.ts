import { defineAgent } from "eve";
import { GOAL_BUDGET_USD } from "./lib/config.ts";

export default defineAgent({
  model: "anthropic/claude-sonnet-5",
  limits: {
    // A goal thread runs for weeks. Past this much model spend since the last
    // approval, it pauses and asks in the thread before it continues.
    sessionUsage: ({ window }) => (window.costUsd ?? 0) >= GOAL_BUDGET_USD,
  },
});
