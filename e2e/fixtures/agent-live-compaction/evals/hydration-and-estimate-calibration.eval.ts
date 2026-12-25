import assert from "node:assert/strict";
import { defineEval, type EveEvalTurn } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import { expectHealthyTurn } from "@eve-e2e/config/cache-checks";

import { CALIBRATION_CASE, PACKET_ALPHA_CODE, PACKET_BETA_CODE } from "../agent/lib/packets";
import type { SessionTelemetry } from "../agent/lib/telemetry";

const MIN_HYDRATED_CONTEXT_WINDOW = 128_000;
const MIN_HYDRATED_MAX_OUTPUT = 4_096;
const MIN_ACTUAL_INPUT_TOKENS = 15_000;
const MIN_ESTIMATE_RATIO = 0.5;
const MAX_ESTIMATE_RATIO = 1.6;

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
 * Verifies two live-model invariants on a static string model with high reasoning:
 * 1. `contextWindowTokens` and `maxOutputTokens` hydrate from catalog metadata.
 * 2. Local `estimateTokens()` stays aligned with provider `usage.inputTokens` after
 *    real high-reasoning tool calls (catching unstripped opaque provider payloads
 *    such as Gemini `thoughtSignature`, Anthropic `signature`, or OpenAI `encryptedContent`).
 */
export default defineEval({
  tags: ["real-model"],
  description:
    "Static model metadata hydrates from catalog and local token estimation matches real provider usage after high-reasoning tool calls.",
  async test(t) {
    const turn = await t.send(
      [
        CALIBRATION_CASE,
        "Alice and Bob are checking two quarterly release audit packets.",
        "Call fetch_packet_alpha to retrieve Section Alpha and fetch_packet_beta to retrieve Section Beta.",
        "After both packets return, reply with both exact packet codes verbatim and a one-sentence confirmation.",
      ].join("\n"),
    );

    expectHealthyTurn(turn);
    turn.calledTool("fetch_packet_alpha", { count: 1 });
    turn.calledTool("fetch_packet_beta", { count: 1 });
    turn.notEvent("context.settled", { data: { kind: "compaction", outcome: "completed" } });
    turn.messageIncludes(PACKET_ALPHA_CODE);
    turn.messageIncludes(PACKET_BETA_CODE);

    const response = await t.target.fetch(
      `/fixture-telemetry?sessionId=${encodeURIComponent(turn.session.id)}`,
    );
    assert.equal(response.ok, true, `telemetry route failed (${response.status})`);
    const telemetry = (await response.json()) as SessionTelemetry;

    const turnCalls = telemetry.calls.filter((entry) => entry.purpose === "turn");
    const actualInputs = modelInputTokens(turn);
    t.log(
      `[calibration] model=${process.env.EVE_E2E_MODEL} turnCalls=${JSON.stringify(turnCalls)} actualInputs=${JSON.stringify(actualInputs)}`,
    );

    assert(turnCalls.length >= 2, "at least two live turn model calls ran");
    assert.equal(
      turnCalls.length,
      actualInputs.length,
      "each turn call has a matching provider usage record",
    );

    for (const call of turnCalls) {
      t.check(
        call.contextWindowTokens,
        satisfies(
          (value: number | undefined) =>
            typeof value === "number" && value >= MIN_HYDRATED_CONTEXT_WINDOW,
          `static model hydrated contextWindowTokens >= ${MIN_HYDRATED_CONTEXT_WINDOW}`,
        ),
      );
      t.check(
        call.maxOutputTokens,
        satisfies(
          (value: number | undefined) =>
            typeof value === "number" && value >= MIN_HYDRATED_MAX_OUTPUT,
          `static model hydrated maxOutputTokens >= ${MIN_HYDRATED_MAX_OUTPUT}`,
        ),
      );
    }

    const finalEstimated = turnCalls.at(-1)?.estimatedInputTokens;
    const finalActual = actualInputs.at(-1);
    assert(
      typeof finalEstimated === "number",
      "final turn call recorded local estimatedInputTokens",
    );
    assert(
      typeof finalActual === "number" && finalActual >= MIN_ACTUAL_INPUT_TOKENS,
      `final turn call sent both large packets (actual inputTokens=${String(finalActual)})`,
    );

    const ratio = finalEstimated / finalActual;
    t.log(
      `[calibration] final step estimated=${finalEstimated} actual=${finalActual} ratio=${ratio.toFixed(3)}`,
    );
    t.check(
      ratio,
      satisfies(
        (value: number) => value >= MIN_ESTIMATE_RATIO && value <= MAX_ESTIMATE_RATIO,
        `token estimate stays within ${MIN_ESTIMATE_RATIO}x-${MAX_ESTIMATE_RATIO}x of provider inputTokens (actual ratio: ${ratio.toFixed(3)})`,
      ),
    );
  },
});
