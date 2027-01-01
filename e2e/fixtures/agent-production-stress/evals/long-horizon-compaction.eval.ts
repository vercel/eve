import assert from "node:assert/strict";
import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { SCENARIO_COMPACTION } from "../agent/lib/scenarios";
import {
  attachPhasesToSamples,
  emitProductionStressMetric,
  extractTurnId,
  fetchDurableTelemetry,
  type RecordedTurnSample,
} from "./helpers";

const PAYLOAD_TURNS = 12;
const FOLLOWUP_TURNS = 7;

export default defineEval({
  description:
    "Production stress: 20-turn durable session with large JSON tool outputs, synthetic providerOptions metadata, text compaction shrink without looping, and approval park/resume.",
  tags: ["stress", "workflow", "compaction", "hitl"],

  async test(t) {
    let session: EveEvalSession | undefined;
    const recorded: RecordedTurnSample[] = [];
    let totalCompactions = 0;

    for (let index = 1; index <= PAYLOAD_TURNS; index += 1) {
      const payloadId = `PKT-${String(index).padStart(2, "0")}`;
      const prompt = `[SCENARIO:${SCENARIO_COMPACTION}] [CALL:large-payload:${payloadId}] Archive audit payload ${payloadId}.`;

      const startedAt = performance.now();
      const result = await (session === undefined ? t.send(prompt) : session.send(prompt));
      const durationMs = performance.now() - startedAt;

      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.sessionId, equals(session.id));
      const reply = turn.reply ?? "";
      result.calledTool("large-payload", { count: 1 });
      assert.ok(
        reply.startsWith(`payload-ack:${payloadId}:`),
        `unexpected payload turn reply: ${reply}`,
      );

      const compacted = result.events.some(
        (event) =>
          event.type === "context.settled" &&
          event.data.kind === "compaction" &&
          event.data.outcome === "completed",
      );
      if (compacted) totalCompactions += 1;

      recorded.push({
        durationMs,
        kind: index === 1 ? "cold" : compacted ? "compaction" : "tool-loop",
        turnId: extractTurnId(result),
        turnNumber: index,
      });

      t.log(
        `compaction turn ${String(index).padStart(2, "0")}/20 (payload ${payloadId}, compacted=${String(compacted)}) in ${durationMs.toFixed(1)} ms`,
      );
    }

    assert.ok(session !== undefined);

    // Turn 13: approval park and resume cycle.
    const approvalMarker = "APPROVAL-GATE-OK-01";
    const parkStart = performance.now();
    const parked = await session.send(
      `[SCENARIO:${SCENARIO_COMPACTION}] [CALL:approval-gate:${approvalMarker}] Request approval to finalize checkpoint.`,
    );
    const parkDurationMs = performance.now() - parkStart;
    parked.calledTool("approval-gate", { count: 1, status: "pending" });
    const approval = session.requireInteraction({
      display: "confirmation",
      toolName: "approval-gate",
    });

    const resumeStart = performance.now();
    const resumed = await session.respond([
      { interactionId: approval.interactionId, optionId: "approve" },
    ]);
    const resumeDurationMs = performance.now() - resumeStart;
    const resumedTurn = resumed.expectOk();
    resumed.calledTool("approval-gate", { count: 1, status: "completed" });
    const resumedReply = resumedTurn.reply ?? "";
    assert.ok(
      resumedReply.includes(`approval-ack:${approvalMarker}:`),
      `unexpected approval resume reply: ${resumedReply}`,
    );

    if (
      [...parked.events, ...resumed.events].some(
        (event) =>
          event.type === "context.settled" &&
          event.data.kind === "compaction" &&
          event.data.outcome === "completed",
      )
    ) {
      totalCompactions += 1;
    }

    recorded.push({
      durationMs: parkDurationMs + resumeDurationMs,
      kind: "approval",
      turnId: extractTurnId(parked),
      turnNumber: PAYLOAD_TURNS + 1,
    });

    // Turns 14..20: light follow-up turns verifying checkpoint retention and no compaction loop.
    const activeSession: EveEvalSession = session;
    let followupCompactions = 0;
    for (let index = 1; index <= FOLLOWUP_TURNS; index += 1) {
      const turnNumber = PAYLOAD_TURNS + 1 + index;
      const startedAt = performance.now();
      const result = await activeSession.send(
        `[SCENARIO:${SCENARIO_COMPACTION}] [FOLLOWUP:${index}] Confirm checkpoint status for follow-up ${index}.`,
      );
      const durationMs = performance.now() - startedAt;
      const turn = result.expectOk();
      const reply = turn.reply ?? "";
      assert.ok(
        reply.includes(`followup-ack:${index}:checkpoint=true:`),
        `expected checkpoint survival on follow-up ${index}, got: ${reply}`,
      );

      const compacted = result.events.some(
        (event) =>
          event.type === "context.settled" &&
          event.data.kind === "compaction" &&
          event.data.outcome === "completed",
      );
      if (compacted) {
        followupCompactions += 1;
        totalCompactions += 1;
      }

      recorded.push({
        durationMs,
        kind: compacted ? "compaction" : "warm",
        turnId: extractTurnId(result),
        turnNumber,
      });

      t.log(
        `compaction turn ${String(turnNumber).padStart(2, "0")}/20 (followup ${index}) in ${durationMs.toFixed(1)} ms`,
      );
    }

    assert.ok(
      totalCompactions >= 1,
      `expected at least 1 text compaction across ${PAYLOAD_TURNS} large payload turns, got ${totalCompactions}`,
    );
    assert.equal(
      followupCompactions,
      0,
      `expected light follow-up turns not to loop compaction, got ${followupCompactions}`,
    );

    const telemetry = await fetchDurableTelemetry(session);
    const messageCounts = telemetry.steps.map((step) => step.messageCount);
    let maxCompactionDrop = 0;
    for (let index = 1; index < messageCounts.length; index += 1) {
      const drop = messageCounts[index - 1]! - messageCounts[index]!;
      if (drop > maxCompactionDrop) maxCompactionDrop = drop;
    }
    const peakMessages = Math.max(...messageCounts, 0);
    assert.ok(
      maxCompactionDrop > 0,
      `expected compaction to shrink message count between steps (counts=${JSON.stringify(messageCounts)})`,
    );

    const samples = attachPhasesToSamples(recorded, telemetry.steps);
    emitProductionStressMetric(t, {
      metadata: {
        followupCompactions,
        maxCompactionDrop,
        peakMessages,
        totalCompactions,
      },
      samples,
      scenario: SCENARIO_COMPACTION,
      sessionId: session.id,
    });

    t.succeeded();
    t.notEvent("turn.settled", { data: { outcome: "failed" } });
  },
});
