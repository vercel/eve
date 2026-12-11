import { defineAgent } from "eve";

export default defineAgent({
  model: "anthropic/claude-opus-5.5",
  limits: {
    // No spending cap: when a cap is reached and no channel can answer the continuation prompt,
    // eve fails the turn (messages come from the board's watcher, not an interactive chat).
    sessionUsage: false,
  },
});
