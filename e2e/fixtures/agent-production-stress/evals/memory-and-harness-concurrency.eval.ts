import assert from "node:assert/strict";
import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { OVERRIDE_TURN_CONTEXT_MARKER, SCENARIO_MEMORY } from "../agent/lib/scenarios";
import {
  attachPhasesToSamples,
  emitProductionStressMetric,
  extractTurnId,
  fetchDurableTelemetry,
  type RecordedTurnSample,
} from "./helpers";

interface MemoryTurnPlan {
  readonly callTool?: boolean;
  readonly expectedAnchors: readonly string[];
  readonly expectedOverrides: readonly string[];
  readonly kind: "cold" | "override" | "tool-loop" | "warm";
  readonly overrideTurnContext?: boolean;
  readonly shift: string;
}

const TURN_PLAN: readonly MemoryTurnPlan[] = [
  {
    expectedAnchors: ["ALPHA"],
    expectedOverrides: [],
    kind: "cold",
    shift: "ALPHA",
  },
  {
    expectedAnchors: ["ALPHA"],
    expectedOverrides: ["BETA_DIRECT"],
    kind: "override",
    overrideTurnContext: true,
    shift: "BETA",
  },
  {
    expectedAnchors: ["ALPHA", "GAMMA"],
    expectedOverrides: ["BETA_DIRECT"],
    kind: "warm",
    shift: "GAMMA",
  },
  {
    callTool: true,
    expectedAnchors: ["ALPHA", "GAMMA", "DELTA"],
    expectedOverrides: ["BETA_DIRECT"],
    kind: "tool-loop",
    shift: "DELTA",
  },
  {
    expectedAnchors: ["ALPHA", "GAMMA", "DELTA", "EPSILON"],
    expectedOverrides: ["BETA_DIRECT"],
    kind: "warm",
    shift: "EPSILON",
  },
  {
    callTool: true,
    expectedAnchors: ["ALPHA", "GAMMA", "DELTA", "EPSILON", "ZETA"],
    expectedOverrides: ["BETA_DIRECT"],
    kind: "tool-loop",
    shift: "ZETA",
  },
];

export default defineEval({
  description:
    "Production stress: append-mode memory recall/capture, async dynamic model/tools/instructions concurrency, and Turn-2 conditional turnContext override preserving Turn-1 memory anchors.",
  tags: ["stress", "workflow", "memory", "harness"],

  async test(t) {
    let session: EveEvalSession | undefined;
    const recorded: RecordedTurnSample[] = [];

    for (const [index, plan] of TURN_PLAN.entries()) {
      const turnNumber = index + 1;
      const parts = [
        `[SCENARIO:${SCENARIO_MEMORY}]`,
        `[TURN:${turnNumber}]`,
        `WORKSPACE_SHIFT=${plan.shift}`,
        ...(plan.overrideTurnContext === true ? [OVERRIDE_TURN_CONTEXT_MARKER] : []),
        ...(plan.callTool === true ? ["[CALL:workspace-tool]"] : []),
        `Coordinate workspace shift ${plan.shift}.`,
      ];

      const startedAt = performance.now();
      const result = await (session === undefined
        ? t.send(parts.join(" "))
        : session.send(parts.join(" ")));
      const durationMs = performance.now() - startedAt;

      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.sessionId, equals(session.id));

      recorded.push({
        durationMs,
        kind: plan.kind,
        turnId: extractTurnId(result),
        turnNumber,
      });

      const reply = turn.reply ?? "";
      const expectedPrefix = `memory-ack:anchors=[${plan.expectedAnchors.join(",")}]:overrides=[${plan.expectedOverrides.join(",")}]`;
      assert.ok(
        reply.startsWith(expectedPrefix),
        `turn ${turnNumber} expected reply starting with "${expectedPrefix}", got "${reply}"`,
      );
      if (plan.overrideTurnContext === true) {
        assert.ok(
          !reply.includes("BETA,"),
          `Turn-2 short-circuit should skip BETA recall while preserving ALPHA anchor: ${reply}`,
        );
      }
      if (plan.callTool === true) {
        result.calledTool("workspace_async_01", { count: 1 });
      }

      t.log(
        `memory turn ${String(turnNumber).padStart(2, "0")}/${TURN_PLAN.length} (${plan.kind}) in ${durationMs.toFixed(1)} ms`,
      );
    }

    assert.ok(session !== undefined);
    const telemetry = await fetchDurableTelemetry(session);
    assert.ok(
      telemetry.steps.every((step) => step.modelId.endsWith("prod-stress-workspace-router")),
      `expected async dynamic model router to select prod-stress-workspace-router on every step, got: ${telemetry.steps.map((step) => step.modelId).join(", ")}`,
    );

    const samples = attachPhasesToSamples(recorded, telemetry.steps);
    emitProductionStressMetric(t, {
      metadata: {
        modelRouterId: "prod-stress-workspace-router",
        overrideTurn: 2,
      },
      samples,
      scenario: SCENARIO_MEMORY,
      sessionId: session.id,
    });

    t.succeeded();
    t.notEvent("turn.settled", { data: { outcome: "failed" } });
  },
});
