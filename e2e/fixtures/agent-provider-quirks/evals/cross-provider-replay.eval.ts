import assert from "node:assert/strict";
import { defineEval, type EveEvalTurn } from "eve/evals";

import {
  CROSS_LAB_CODE,
  CROSS_PROVIDER_CASE,
  RELAY_TURN_2_MARKER,
  RELAY_TURN_3_MARKER,
  crossProviderSequence,
} from "../agent/lib/cases";

function assertRanOnModel(turn: EveEvalTurn, expectedModelId: string) {
  turn.expectOk();
  turn.noFailedCalls();
  turn.notEvent("model.settled", { data: { outcome: "failed" } });
  const runs = turn.events.filter((event) => event.type === "model.started");
  assert(runs.length > 0, "the turn invoked a model");
  assert(
    runs.every(({ data }) => data.modelId === expectedModelId),
    `expected model ${expectedModelId}, saw ${runs.map((r) => r.data.modelId).join(", ")}`,
  );
}

/**
 * Runs Turn 1 on the matrix model with high reasoning and a tool call (emitting real
 * provider reasoning signatures), then switches to the other two labs on Turns 2 and 3
 * via `defineHarness({ model })`. Proves cross-provider history replay succeeds without
 * rejected `thoughtSignature`, `encryptedContent`, or `signature` payloads.
 */
export default defineEval({
  tags: ["real-model"],
  description:
    "High-reasoning tool-call history replays cleanly across OpenAI, Anthropic, and Gemini mid-session.",
  async test(t) {
    const startModel = process.env.EVE_E2E_MODEL ?? "openai/gpt-6.1-sol";
    const [firstModel, secondModel, thirdModel] = crossProviderSequence(startModel);

    const first = await t.send(
      [
        CROSS_PROVIDER_CASE,
        "Alice needs the release verification code for Bob's checklist.",
        "Call lookup_release_code once, then reply with the exact code verbatim.",
      ].join("\n"),
    );
    assertRanOnModel(first, firstModel);
    first.calledTool("lookup_release_code", { count: 1 });
    first.messageIncludes(CROSS_LAB_CODE);

    const second = await first.session.send(
      [
        RELAY_TURN_2_MARKER,
        "Without calling any tool, repeat the exact release verification code from the previous turn for Bob's notes.",
      ].join("\n"),
    );
    assertRanOnModel(second, secondModel);
    second.usedNoTools();
    second.messageIncludes(CROSS_LAB_CODE);

    const third = await first.session.send(
      [
        RELAY_TURN_3_MARKER,
        "Without calling any tool, confirm the exact release verification code one last time.",
      ].join("\n"),
    );
    assertRanOnModel(third, thirdModel);
    third.usedNoTools();
    third.messageIncludes(CROSS_LAB_CODE);
  },
});
