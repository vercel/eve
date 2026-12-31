import assert from "node:assert/strict";
import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { SCENARIO_CATALOG, TOGGLE_ON_MARKER } from "../agent/lib/scenarios";
import {
  attachPhasesToSamples,
  emitProductionStressMetric,
  extractTurnId,
  fetchDurableTelemetry,
  type RecordedTurnSample,
} from "./helpers";

interface CatalogTurnPlan {
  readonly callDirective?: "[CALL:single-tool]" | "[CALL:two-step]";
  readonly kind: "cold" | "memo-update" | "toggle" | "tool-loop" | "warm";
  readonly memoEpoch: number;
  readonly toggleOn: boolean;
}

const TURN_PLAN: readonly CatalogTurnPlan[] = [
  { kind: "cold", memoEpoch: 0, toggleOn: true },
  { kind: "warm", memoEpoch: 0, toggleOn: true },
  { kind: "warm", memoEpoch: 0, toggleOn: true },
  { kind: "memo-update", memoEpoch: 1, toggleOn: true },
  { callDirective: "[CALL:single-tool]", kind: "tool-loop", memoEpoch: 1, toggleOn: true },
  { kind: "toggle", memoEpoch: 1, toggleOn: false },
  { kind: "memo-update", memoEpoch: 2, toggleOn: false },
  { callDirective: "[CALL:two-step]", kind: "tool-loop", memoEpoch: 2, toggleOn: true },
  { kind: "warm", memoEpoch: 2, toggleOn: true },
  { kind: "memo-update", memoEpoch: 3, toggleOn: true },
  { kind: "toggle", memoEpoch: 3, toggleOn: false },
  { callDirective: "[CALL:two-step]", kind: "tool-loop", memoEpoch: 3, toggleOn: true },
];

export default defineEval({
  description:
    "Production stress: 200 dynamic tools, 80 dynamic instruction sections, 16 KB session and turn-keyed memos, durable state updates, and multi-step tool calls.",
  tags: ["stress", "workflow", "catalog"],

  async test(t) {
    let session: EveEvalSession | undefined;
    const recorded: RecordedTurnSample[] = [];
    let expectedStateUpdates = 0;

    for (const [index, plan] of TURN_PLAN.entries()) {
      const turnNumber = index + 1;
      const parts = [
        `[SCENARIO:${SCENARIO_CATALOG}]`,
        `[TURN:${turnNumber}]`,
        `[MEMO_EPOCH:${plan.memoEpoch}]`,
        ...(plan.toggleOn ? [TOGGLE_ON_MARKER] : []),
        ...(plan.callDirective !== undefined ? [plan.callDirective] : []),
        `Process catalog turn ${turnNumber} (${plan.kind}).`,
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
      assert.ok(
        reply.includes(`catalog-ack:turn=${turnNumber}:`),
        `expected catalog ack on turn ${turnNumber}, got: ${reply}`,
      );

      if (plan.callDirective === "[CALL:single-tool]") {
        expectedStateUpdates += 1;
        result.calledTool("state-counter", { count: 1 });
        assert.ok(reply.includes(`"updates":${expectedStateUpdates}`));
      } else if (plan.callDirective === "[CALL:two-step]") {
        expectedStateUpdates += 1;
        result.calledTool("state-counter", { count: 1 });
        result.calledTool("dyn-single-01", { count: 1 });
        result.calledTool("catalog_direct_001", { count: 1 });
        assert.ok(reply.includes(`"updates":${expectedStateUpdates}`));
      }

      t.log(
        `catalog turn ${String(turnNumber).padStart(2, "0")}/${TURN_PLAN.length} (${plan.kind}) in ${durationMs.toFixed(1)} ms`,
      );
    }

    assert.ok(session !== undefined);
    const telemetry = await fetchDurableTelemetry(session);
    const maxToolCount = Math.max(...telemetry.steps.map((step) => step.toolCount), 0);
    const minToolCount = Math.min(...telemetry.steps.map((step) => step.toolCount));

    // Direct tools exposed when toggled on: 160 dynamic direct + static/directory tools;
    // when toggled off, 6 conditional tools drop out.
    assert.ok(
      maxToolCount >= 165,
      `expected >=165 direct tools exposed at peak (200 dynamic total with 40 deferred), got ${maxToolCount}`,
    );
    assert.ok(
      maxToolCount - minToolCount >= 6,
      `expected conditional tool toggle delta >= 6 (max=${maxToolCount}, min=${minToolCount})`,
    );

    const samples = attachPhasesToSamples(recorded, telemetry.steps);
    emitProductionStressMetric(t, {
      metadata: {
        dynamicInstructions: 80,
        dynamicTools: 200,
        maxDirectToolsExposed: maxToolCount,
        minDirectToolsExposed: minToolCount,
        stateUpdates: expectedStateUpdates,
      },
      samples,
      scenario: SCENARIO_CATALOG,
      sessionId: session.id,
    });

    t.succeeded();
    t.notEvent("turn.settled", { data: { outcome: "failed" } });
  },
});
