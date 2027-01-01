import assert from "node:assert/strict";
import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { CalibrationSessionTelemetry } from "@eve-e2e/config";
import { expectHealthyTurn } from "@eve-e2e/config/cache-checks";

import { LIVE_COMPACTION_CASE, PACKET_ALPHA_CODE, PACKET_BETA_CODE } from "../agent/lib/packets";

const MIN_HYDRATED_CONTEXT_WINDOW = 128_000;

/**
 * Exercises real end-to-end compaction against the live model endpoint:
 * Turn 1 retrieves Section Alpha (~12k tokens, below the 20k test ceiling).
 * Turn 2 retrieves Section Beta (~12k tokens), crossing the ceiling and triggering
 * live compaction on the real model's history.
 * Turn 3 replays the compacted history on a follow-up turn without re-compacting
 * and confirms both packet codes survived.
 */
export default defineEval({
  tags: ["real-model"],
  description:
    "Live compaction triggers once on large tool results and replays cleanly on follow-up turns.",
  async test(t) {
    const first = await t.send(
      [
        LIVE_COMPACTION_CASE,
        "Alice is archiving the quarterly audit packets for Bob.",
        "Call fetch_packet_alpha once to retrieve Section Alpha, then reply with its exact packet code and a one-sentence summary.",
      ].join("\n"),
    );
    expectHealthyTurn(first);
    first.calledTool("fetch_packet_alpha", { count: 1 });
    first.messageIncludes(PACKET_ALPHA_CODE);

    const second = await first.session.send(
      [
        "Now call fetch_packet_beta once to retrieve Section Beta.",
        "Reply with Section Beta's exact packet code and a one-sentence summary.",
      ].join("\n"),
    );
    expectHealthyTurn(second);
    second.calledTool("fetch_packet_beta", { count: 1 });
    second.messageIncludes(PACKET_BETA_CODE);

    const compactionEvents = [...first.events, ...second.events].filter(
      (event) =>
        event.type === "context.settled" &&
        event.data.kind === "compaction" &&
        event.data.outcome === "completed",
    );
    t.check(
      compactionEvents.length,
      satisfies(
        (count: number) => count >= 1,
        "live compaction completed after both large tool results entered history",
      ),
    );

    const third = await first.session.send(
      "Without calling any tool, list both packet codes (Section Alpha and Section Beta) so Bob can close the audit.",
    );
    expectHealthyTurn(third);
    third.usedNoTools();
    third.notEvent("context.settled", { data: { kind: "compaction", outcome: "completed" } });
    third.messageIncludes(PACKET_ALPHA_CODE);
    third.messageIncludes(PACKET_BETA_CODE);

    const response = await t.target.fetch(
      `/fixture-telemetry?sessionId=${encodeURIComponent(first.session.id)}`,
    );
    assert.equal(response.ok, true, `telemetry route failed (${response.status})`);
    const telemetry = (await response.json()) as CalibrationSessionTelemetry;
    t.log(
      `[live-compaction] model=${process.env.EVE_E2E_MODEL} calls=${telemetry.calls.length} compactions=${JSON.stringify(telemetry.compactions)}`,
    );

    assert(telemetry.compactions.length >= 1, "compaction stage observed hydrated model metadata");
    for (const compact of telemetry.compactions) {
      t.check(
        compact.contextWindowTokens,
        satisfies(
          (value: number | undefined) =>
            typeof value === "number" && value >= MIN_HYDRATED_CONTEXT_WINDOW,
          `compaction stage received hydrated contextWindowTokens >= ${MIN_HYDRATED_CONTEXT_WINDOW}`,
        ),
      );
    }
  },
});
