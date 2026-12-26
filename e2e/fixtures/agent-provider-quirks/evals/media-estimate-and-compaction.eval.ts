import assert from "node:assert/strict";
import { defineEval, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import { expectHealthyTurn } from "@eve-e2e/config/cache-checks";

import { APPENDIX_CANARY_CODE, MEDIA_CANARY_CODE, MEDIA_COMPACTION_CASE } from "../agent/lib/cases";
import type { QuirkSessionTelemetry } from "../agent/lib/telemetry";

const MIN_ACTUAL_INPUT_TOKENS = 8_000;
const MIN_ESTIMATE_RATIO = 0.4;
const MAX_ESTIMATE_RATIO = 1.8;

function modelInputTokens(turn: EveEvalTurn): number[] {
  return turn.events.flatMap((event) =>
    event.type === "usage.recorded" &&
    event.data.kind === "model" &&
    event.data.owner !== undefined &&
    "runId" in event.data.owner &&
    typeof event.data.usage.inputTokens === "number"
      ? [event.data.usage.inputTokens]
      : [],
  );
}

/**
 * Verifies multimodal tool results (prose + PNG + PDF) end-to-end on real providers:
 * Turn 1 calibrates eve's local media+text token estimate against real provider `inputTokens`.
 * Turn 2 adds a large text appendix to trigger live compaction over the media exchange.
 * Turn 3 replays the post-compaction file-stubbed history cleanly without provider media errors.
 */
export default defineEval({
  tags: ["real-model"],
  description:
    "Multimodal tool outputs calibrate against real provider token usage and replay cleanly after live compaction.",
  async test(t) {
    const first = await t.send(
      [
        MEDIA_COMPACTION_CASE,
        "Alice is collecting visual release evidence for Bob.",
        "Call fetch_visual_evidence once, then reply with its exact Evidence Code and a one-sentence summary.",
      ].join("\n"),
    );
    expectHealthyTurn(first);
    first.calledTool("fetch_visual_evidence", { count: 1 });
    first.messageIncludes(MEDIA_CANARY_CODE);

    const firstTelemetryResponse = await t.target.fetch(
      `/fixture-telemetry?sessionId=${encodeURIComponent(first.session.id)}`,
    );
    assert.equal(
      firstTelemetryResponse.ok,
      true,
      `telemetry route failed (${firstTelemetryResponse.status})`,
    );
    const firstTelemetry = (await firstTelemetryResponse.json()) as QuirkSessionTelemetry;
    const firstTurnCalls = firstTelemetry.calls.filter((entry) => entry.purpose === "turn");
    const firstActualInputs = modelInputTokens(first);
    const mediaEstimated = firstTurnCalls.at(-1)?.estimatedInputTokens;
    const mediaActual = firstActualInputs.at(-1);
    assert(typeof mediaEstimated === "number", "recorded local estimate for multimodal step");
    assert(
      typeof mediaActual === "number" && mediaActual >= MIN_ACTUAL_INPUT_TOKENS,
      `multimodal step sent full evidence payload (actual=${String(mediaActual)})`,
    );
    const ratio = mediaEstimated / mediaActual;
    t.log(
      `[media-calibration] model=${process.env.EVE_E2E_MODEL} estimated=${mediaEstimated} actual=${mediaActual} ratio=${ratio.toFixed(3)}`,
    );
    t.check(
      ratio,
      satisfies(
        (value: number) => value >= MIN_ESTIMATE_RATIO && value <= MAX_ESTIMATE_RATIO,
        `multimodal token estimate stays within ${MIN_ESTIMATE_RATIO}x-${MAX_ESTIMATE_RATIO}x of provider inputTokens (actual: ${ratio.toFixed(3)})`,
      ),
    );

    const second = await first.session.send(
      "Now call fetch_text_appendix once, then reply with its exact Evidence Code and a one-sentence summary.",
    );
    second.expectOk();
    second.noFailedCalls();
    second.notEvent("model.settled", { data: { outcome: "failed" } });
    second.notEvent("model.settled", { data: { finishReason: "content-filter" } });
    second.calledTool("fetch_text_appendix", { count: 1 });
    second.messageIncludes(APPENDIX_CANARY_CODE);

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
        "live compaction ran over the multimodal tool-call history",
      ),
    );

    const third = await first.session.send(
      "Without calling any tool, reply with both exact Evidence Codes from our review so Bob can close the handoff.",
    );
    expectHealthyTurn(third);
    third.usedNoTools();
    third.notEvent("context.settled", { data: { kind: "compaction", outcome: "completed" } });
    third.messageIncludes(MEDIA_CANARY_CODE);
    third.messageIncludes(APPENDIX_CANARY_CODE);
  },
});
