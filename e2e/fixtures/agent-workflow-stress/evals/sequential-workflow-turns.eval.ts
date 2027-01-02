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
      postMs?: number;
      postServerTiming?: string;
      sendEpochMs: number;
      settledAt?: number;
      settledEpochMs: number;
      streamHeadersMs?: number;
      streamServerTiming?: string;
      turnNumber: number;
      turnStartedAt?: number;
    }> = [];

    const originalFetch = globalThis.fetch;
    let currentTurnFetch:
      | {
          postMs?: number;
          postServerTiming?: string;
          streamHeadersMs?: number;
          streamServerTiming?: string;
        }
      | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (
        init?.method ??
        (typeof input === "object" && "method" in input ? input.method : "GET")
      ).toUpperCase();
      const started = performance.now();
      const response = await originalFetch(input, init);
      const elapsed = performance.now() - started;
      if (currentTurnFetch !== undefined) {
        const timing = response.headers.get("server-timing") ?? undefined;
        if (method === "POST" && url.includes("/eve/v1/session")) {
          currentTurnFetch.postMs = elapsed;
          currentTurnFetch.postServerTiming = timing;
        } else if (method === "GET" && url.includes("/stream")) {
          currentTurnFetch.streamHeadersMs = elapsed;
          currentTurnFetch.streamServerTiming = timing;
        }
      }
      return response;
    }) as typeof globalThis.fetch;

    try {
      for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
        const marker = `sequential-turn-${String(turnNumber).padStart(3, "0")}`;
        currentTurnFetch = {};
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
          postMs: currentTurnFetch.postMs,
          postServerTiming: currentTurnFetch.postServerTiming,
          sendEpochMs,
          settledAt: eventAt("turn.settled"),
          settledEpochMs,
          streamHeadersMs: currentTurnFetch.streamHeadersMs,
          streamServerTiming: currentTurnFetch.streamServerTiming,
          turnNumber,
          turnStartedAt: eventAt("turn.started"),
        });

        await t.require(turn.sessionId, equals(session.id));
        await t.require(turn.reply, equals(`stress-ack:${turnNumber}:${marker}`));
      }
    } finally {
      globalThis.fetch = originalFetch;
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
