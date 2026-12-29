import assert from "node:assert/strict";
import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { FANOUT_BATCH_SIZE, SCENARIO_ORCHESTRATOR } from "../agent/lib/scenarios";
import {
  attachPhasesToSamples,
  emitProductionStressMetric,
  extractTurnId,
  fetchDurableTelemetry,
  type RecordedTurnSample,
} from "./helpers";

interface OrchestratorTurnPlan {
  readonly directive: string;
  readonly expectedReply: string;
  readonly expectedFanoutCalls: number;
  readonly expectedSubagentCalls: number;
  readonly kind: "cold" | "combined" | "fanout" | "subagent";
}

const TURN_PLAN: readonly OrchestratorTurnPlan[] = [
  {
    directive: "[FANOUT:batch-01]",
    expectedFanoutCalls: FANOUT_BATCH_SIZE,
    expectedReply: `fanout-ack:batch-01:count=${FANOUT_BATCH_SIZE}`,
    expectedSubagentCalls: 0,
    kind: "cold",
  },
  {
    directive: "[DELEGATE:task-01]",
    expectedFanoutCalls: 0,
    expectedReply: "delegate-ack:task-01:WORKER_RESULT:task-01:ok",
    expectedSubagentCalls: 1,
    kind: "subagent",
  },
  {
    directive: "[COMBINED:batch-02:task-02]",
    expectedFanoutCalls: FANOUT_BATCH_SIZE,
    expectedReply: "combined-ack:batch-02:task-02:WORKER_RESULT:task-02:ok",
    expectedSubagentCalls: 1,
    kind: "combined",
  },
  {
    directive: "[FANOUT:batch-03]",
    expectedFanoutCalls: FANOUT_BATCH_SIZE,
    expectedReply: `fanout-ack:batch-03:count=${FANOUT_BATCH_SIZE}`,
    expectedSubagentCalls: 0,
    kind: "fanout",
  },
  {
    directive: "[DELEGATE:task-03]",
    expectedFanoutCalls: 0,
    expectedReply: "delegate-ack:task-03:WORKER_RESULT:task-03:ok",
    expectedSubagentCalls: 1,
    kind: "subagent",
  },
  {
    directive: "[COMBINED:batch-04:task-04]",
    expectedFanoutCalls: FANOUT_BATCH_SIZE,
    expectedReply: "combined-ack:batch-04:task-04:WORKER_RESULT:task-04:ok",
    expectedSubagentCalls: 1,
    kind: "combined",
  },
];

export default defineEval({
  description:
    "Production stress: parallel tool-call fan-out batches, mounted subagent delegation, and multiple read-only harness observers.",
  tags: ["stress", "workflow", "orchestrator", "subagents"],

  async test(t) {
    let session: EveEvalSession | undefined;
    const recorded: RecordedTurnSample[] = [];

    for (const [index, plan] of TURN_PLAN.entries()) {
      const turnNumber = index + 1;
      const prompt = `[SCENARIO:${SCENARIO_ORCHESTRATOR}] ${plan.directive} Run orchestrator batch ${turnNumber}.`;

      const startedAt = performance.now();
      const result = await (session === undefined ? t.send(prompt) : session.send(prompt));
      const durationMs = performance.now() - startedAt;

      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.sessionId, equals(session.id));
      await t.require(turn.reply, equals(plan.expectedReply));

      if (plan.expectedFanoutCalls > 0) {
        result.calledTool("fanout-worker", { count: plan.expectedFanoutCalls });
      }
      if (plan.expectedSubagentCalls > 0) {
        result.event("child.opened", {
          count: plan.expectedSubagentCalls,
          data: { name: "worker" },
        });
      }

      recorded.push({
        durationMs,
        kind: plan.kind,
        turnId: extractTurnId(result),
        turnNumber,
      });

      t.log(
        `orchestrator turn ${String(turnNumber).padStart(2, "0")}/${TURN_PLAN.length} (${plan.kind}) in ${durationMs.toFixed(1)} ms`,
      );
    }

    assert.ok(session !== undefined);
    const telemetry = await fetchDurableTelemetry(session);
    const samples = attachPhasesToSamples(recorded, telemetry.steps);

    emitProductionStressMetric(t, {
      metadata: {
        fanoutBatchSize: FANOUT_BATCH_SIZE,
        observerEventEntries: Object.keys(telemetry.observerCounts).length,
        subagentDelegations: TURN_PLAN.reduce((sum, item) => sum + item.expectedSubagentCalls, 0),
      },
      samples,
      scenario: SCENARIO_ORCHESTRATOR,
      sessionId: session.id,
    });

    t.succeeded();
    t.noFailedCalls();
    t.notEvent("turn.settled", { data: { outcome: "failed" } });
  },
});
