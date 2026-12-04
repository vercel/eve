import { defineDynamic } from "eve";
import { defineInstructions } from "eve/instructions";

import { LATENCY_MS, sleep } from "../lib/fixture";

// Recalled memory for the turn, as a user-role instruction, fetched once per turn.
export default defineDynamic(async (ctx) => {
  const turnId = ctx.turn?.id ?? null;
  const recalled = await ctx.memo(["recall", turnId], async () => {
    await sleep(LATENCY_MS.recall);
    return `Recalled notes for this turn (${turnId ?? "first"}): the customer prefers email follow-ups.`;
  });
  return defineInstructions({ content: recalled, role: "user" });
});
