import assert from "node:assert/strict";
import { defineEval } from "eve/evals";
import { expectHealthyTurn } from "@eve-e2e/config/cache-checks";

import { LENGTH_CONTINUATION_CASE } from "../agent/lib/cases";

/**
 * Forces a deterministic provider `finishReason: "length"` cutoff on Step 0 via a tiny
 * `maxOutputTokens` override in `defineHarness({ request })`, then lifts the cap on
 * Step 1+ so `defaultContinuationHarness` resumes and completes the reply.
 */
export default defineEval({
  tags: ["real-model"],
  description:
    "A real provider length cutoff triggers automatic continuation and completes cleanly.",
  async test(t) {
    const turn = await t.send(
      [
        LENGTH_CONTINUATION_CASE,
        "Alice is formatting a numbered release checklist for Bob.",
        "Without calling any tool, write exactly 20 lines formatted as `ITEM-01: Release check number 1 verified for staging handoff.` through `ITEM-20: Release check number 20 verified for staging handoff.`.",
        "Include every line from ITEM-01 through ITEM-20 in order.",
      ].join("\n"),
    );

    expectHealthyTurn(turn);
    turn.usedNoTools();
    turn.event("model.settled", {
      data: { finishReason: "length" },
      count: (count) => count >= 1,
    });
    turn.event("model.settled", {
      data: { finishReason: "stop" },
      count: 1,
    });

    const combinedText = turn.events
      .flatMap((event) =>
        event.type === "content.completed" && typeof event.data.value === "string"
          ? [event.data.value]
          : [],
      )
      .join("\n");
    assert(
      combinedText.includes("ITEM-01") && combinedText.includes("ITEM-20"),
      `expected combined continuation output to include ITEM-01 and ITEM-20, got ${combinedText.slice(0, 300)}...${combinedText.slice(-300)}`,
    );
  },
});
