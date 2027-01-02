import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

const TURN_COUNT = 100;
const PERFORMANCE_LOG_PREFIX = "EVE_WORKFLOW_STRESS_METRIC=";
const PHASES_LOG_PREFIX = "EVE_WORKFLOW_STRESS_PHASES=";

export default defineEval({
  description: "Workflow stress: one durable session completes 100 sequential turns.",
  tags: ["stress", "workflow", "sequential"],

  async test(t) {
    let session: EveEvalSession | undefined;
    const samples: Array<{ durationMs: number; turnNumber: number }> = [];
    const phases: Array<{
      durationMs: number;
      modelFinishedAt?: number;
      modelStartedAt?: number;
      sendEpochMs: number;
      settledAt?: number;
      settledEpochMs: number;
      turnNumber: number;
      turnStartedAt?: number;
    }> = [];

    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const marker = `sequential-turn-${String(turnNumber).padStart(3, "0")}`;
      const sendEpochMs = Date.now();
      const startedAt = performance.now();
      const result = await (session === undefined ? t.send(marker) : session.send(marker));
      const durationMs = performance.now() - startedAt;
      const settledEpochMs = Date.now();
      const elapsedSeconds = durationMs / 1_000;

      samples.push({ durationMs, turnNumber });

      t.log(
        `turn ${String(turnNumber).padStart(3, "0")}/${TURN_COUNT} completed in ${elapsedSeconds.toFixed(3)}s`,
      );

      session ??= result.session;

      const turn = result.expectOk();
      const eventAt = (type: string) => {
        const match = turn.events.find((event) => event.type === type);
        const at = match !== undefined && "meta" in match ? match.meta?.at : undefined;
        if (typeof at !== "string") return undefined;
        const parsed = Date.parse(at);
        return Number.isFinite(parsed) ? parsed : undefined;
      };
      phases.push({
        durationMs,
        modelFinishedAt: eventAt("model.finished"),
        modelStartedAt: eventAt("model.started"),
        sendEpochMs,
        settledAt: eventAt("turn.settled"),
        settledEpochMs,
        turnNumber,
        turnStartedAt: eventAt("turn.started"),
      });

      await t.require(turn.sessionId, equals(session.id));
      await t.require(turn.reply, equals(`stress-ack:${turnNumber}:${marker}`));
    }

    t.log(
      `${PERFORMANCE_LOG_PREFIX}${JSON.stringify({
        fixture: "agent-workflow-stress",
        scenario: "sequential",
        schemaVersion: 1,
        sessionId: session?.id,
        samples,
        unit: "milliseconds",
      })}`,
    );
    t.log(
      `${PHASES_LOG_PREFIX}${JSON.stringify({
        fixture: "agent-workflow-stress",
        phases,
        scenario: "sequential",
        sessionId: session?.id,
      })}`,
    );

    t.succeeded();
    t.event("session.started", { count: 1 });
    t.event("turn.started", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
    t.notEvent("turn.settled", { data: { outcome: "failed" } });
  },
});
