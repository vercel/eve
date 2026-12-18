import { test } from "node:test";
import assert from "node:assert/strict";
import { TraceAccumulator, readTraces, traceFindings } from "../../extension/lib/traces.js";
import type { Run } from "../../extension/lib/types.js";
import { config, requestFixture } from "./fixtures.js";

const run = (id: string, overrides: Partial<Run> = {}): Run => ({
  id,
  status: "completed",
  createdAt: 1000,
  scheduled: false,
  trigger: "slack",
  ...overrides,
});

const call = (name: string, status: string, extra: Record<string, unknown> = {}) => ({
  id: `${name}-${status}-${Math.random()}`,
  name,
  status,
  input: "PRIVATE tool input",
  output: "PRIVATE tool output",
  startedAt: "2026-12-05T00:00:00.000Z",
  completedAt: "2026-12-05T00:00:01.500Z",
  ...extra,
});

function trace(turns: unknown[], metadata: Record<string, unknown> = {}) {
  return {
    trace: {
      runId: "run",
      framework: "eve",
      metadata: { model: "anthropic/claude-opus-5.5", commitSha: "abcdef1234567890", ...metadata },
      eve: { runId: "run", turns },
    },
    meta: { dataSource: "agent-otel", dataConfidence: "real" },
  };
}

const failingTurn = {
  id: "turn-1",
  status: "failed",
  errorCode: "MODEL_CALL_FAILED",
  startedAt: "2026-12-05T00:00:00.000Z",
  completedAt: "2026-12-05T00:00:30.000Z",
  messages: [{ id: "m", role: "user", content: "PRIVATE prompt", createdAt: "x" }],
  reasoning: "PRIVATE reasoning",
  timeline: [
    {
      id: "a",
      type: "message",
      role: "assistant",
      content: "PRIVATE reply",
      stepIndex: 0,
      finishReason: "tool-calls",
    },
    {
      id: "b",
      type: "message",
      role: "assistant",
      content: "PRIVATE reply",
      stepIndex: 3,
      finishReason: "length",
    },
  ],
  toolCalls: [
    call("git__gh", "failed", { error: { code: "TOOL_FAILED", message: "PRIVATE stderr" } }),
    call("git__gh", "completed"),
    call("analyst", "completed", { childRunId: "child" }),
    ...Array.from({ length: 8 }, () => call("bash", "completed")),
  ],
  decisions: [
    { id: "d", purpose: "tool-approval", outcome: "failed", startedAt: "x", completedAt: "y" },
  ],
  usage: { inputTokens: 100, cachedInputTokens: 300, outputTokens: 50, reasoningTokens: 10 },
  costUsd: 0.25,
  metadata: { principal: { current: { type: "user", id: "PRIVATE-user" } } },
  humanInputRequest: {
    id: "h",
    prompt: "PRIVATE prompt",
    createdAt: "x",
    kind: "session-limit-continuation",
  },
};

test("trace aggregation keeps statuses, codes, steps and usage but no content", () => {
  const accumulator = new TraceAccumulator();
  assert.equal(accumulator.addRun(run("one"), trace([failingTurn])), "read");
  assert.equal(
    accumulator.addRun(run("two", { status: "failed" }), trace([{ ...failingTurn, id: "turn-2" }])),
    "read",
  );
  assert.equal(
    accumulator.addRun(run("three"), { trace: null, meta: { traceUnavailableReason: "no_spans" } }),
    "unavailable",
  );
  const insights = accumulator.insights(
    { from: 1, to: 2 },
    { runs: 3, requested: 3, unavailable: 1, failed: 0, truncated: false, reasons: [] },
  );
  const text = JSON.stringify(insights);
  assert.ok(!text.includes("PRIVATE"), text);
  assert.equal(insights.coverage.read, 2);
  assert.deepEqual(insights.runs.byModel, { "anthropic/claude-opus-5.5": 2 });
  assert.deepEqual(insights.runs.byCommit, [{ commit: "abcdef123456", runs: 2, failed: 1 }]);
  assert.deepEqual(insights.turns.errorCodes, [{ key: "MODEL_CALL_FAILED", count: 2 }]);
  assert.equal(insights.turns.finishReasons.length, 2);
  assert.equal(insights.turns.sessionLimitContinuations, 2);
  assert.deepEqual(insights.turns.steps, { p50: 4, p95: 4, max: 4 });
  assert.deepEqual(insights.turns.principals, { user: 2 });
  const gh = insights.tools.find((tool) => tool.name === "git__gh")!;
  assert.deepEqual(gh.statuses, { failed: 2, completed: 2 });
  assert.deepEqual(gh.errorCodes, [{ key: "TOOL_FAILED", count: 2 }]);
  assert.deepEqual(gh.durationMs, { p50: 1500, p95: 1500, max: 1500 });
  assert.equal(insights.tools.find((tool) => tool.name === "bash")!.turnsWithBurst, 2);
  assert.equal(insights.tools.find((tool) => tool.name === "analyst")!.subagentCalls, 2);
  assert.equal(insights.usage.cacheHitRatio, 0.75);
  assert.equal(insights.usage.costUsd, 0.5);
  assert.deepEqual(insights.decisions, { "tool-approval:failed": 2 });

  const findings = traceFindings(insights);
  const keys = findings.map((f) => `${f.target}:${f.metric}:${f.count}`).sort();
  assert.deepEqual(keys, [
    "agent:failure:2",
    "bash:redundancy:2",
    "decision:tool-approval:failure:2",
    "git__gh:failure:2",
    "model-output-limit:failure:2",
    "session-limit:failure:2",
  ]);
});

test("trace aggregation fills missing versions and rejects non-identifier metadata", () => {
  const accumulator = new TraceAccumulator();
  accumulator.addRun(
    run("one"),
    trace([{ errorCode: "invalid/code" }], {
      model: "local-model",
      frameworkVersion: "1.2.0-rc.1+build",
    }),
  );
  accumulator.addRun(
    run("two", { model: "fixture/default", frameworkVersion: "1.1.0" }),
    trace([{}], { model: "not/a/model/path", frameworkVersion: "1.0.0" }),
  );
  accumulator.addRun(
    run("three"),
    trace([{}], { model: "PRIVATE text", frameworkVersion: "PRIVATE text" }),
  );
  const insights = accumulator.insights(
    { from: 1, to: 2 },
    { runs: 3, requested: 3, unavailable: 0, failed: 0, truncated: false, reasons: [] },
  );
  assert.deepEqual(insights.runs.byFrameworkVersion, { "1.2.0-rc.1+build": 1, "1.1.0": 1 });
  assert.deepEqual(insights.runs.byModel, { "local-model": 1, "fixture/default": 1, unknown: 1 });
  assert.deepEqual(insights.turns.errorCodes, []);
});

test("readTraces reads the newest runs with bounded concurrency and reports failures", async () => {
  const seen: URL[] = [];
  let active = 0,
    peak = 0;
  const request = requestFixture(async (url) => {
    seen.push(url);
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    const id = url.searchParams.get("runId");
    if (id === "forbidden") return new Response("PRIVATE", { status: 403 });
    if (id === "empty") return Response.json({ trace: null, meta: {} });
    return Response.json(trace([failingTurn]));
  });
  const runs = [
    run("old", { createdAt: 1 }),
    run("forbidden", { createdAt: 5 }),
    run("empty", { createdAt: 4 }),
    run("a", { createdAt: 3, sessionId: "session-a" }),
    run("b", { createdAt: 2 }),
  ];
  const c = config({ telemetry: { traces: { maxRuns: 4, concurrency: 2 } } });
  const insights = await readTraces(c, runs, { from: 1, to: 2 }, request);
  assert.equal(seen.length, 4);
  assert.ok(peak <= 2);
  assert.ok(!seen.some((url) => url.searchParams.get("runId") === "old"));
  const withSession = seen.find((url) => url.searchParams.get("runId") === "a")!;
  assert.equal(withSession.pathname, "/api/observability/agent-runs");
  assert.equal(withSession.searchParams.get("trace"), "1");
  assert.equal(withSession.searchParams.get("sessionId"), "session-a");
  assert.equal(withSession.searchParams.get("project"), "prj_fixture");
  assert.equal(withSession.searchParams.get("environment"), "production");
  assert.deepEqual(
    { ...insights.coverage, reasons: insights.coverage.reasons },
    {
      runs: 5,
      requested: 4,
      read: 2,
      unavailable: 1,
      failed: 1,
      contentOmitted: 0,
      truncated: true,
      reasons: ["1× HTTP 403"],
    },
  );
  assert.ok(!JSON.stringify(insights).includes("PRIVATE"));
});

test("readTraces reads a trace too large to return whole by turn", async () => {
  const seen: URL[] = [];
  const request = requestFixture((url) => {
    seen.push(url);
    const params = url.searchParams;
    if (params.get("turnIndex") === "1")
      return Response.json({
        turnIndex: {
          runId: "big",
          sessionId: "session-big",
          contentOmitted: false,
          chunks: [
            { turnIds: ["turn-1"], from: 10, to: 20, contextFrom: 5 },
            { turnIds: ["turn-2"], from: 20, to: null, contextFrom: 15 },
          ],
        },
      });
    if (params.get("turnChunk") === "1") {
      const [id] = JSON.parse(params.get("turnIds")!) as string[];
      return Response.json(trace([{ ...failingTurn, id }]));
    }
    return Response.json({ code: "trace_too_large" }, { status: 413 });
  });
  const c = config({ telemetry: { traces: { maxRuns: 1, concurrency: 1 } } });
  const day = { from: Date.parse("2026-12-05") / 1000, to: Date.parse("2026-12-06") / 1000 };
  const insights = await readTraces(c, [run("big")], day, request);
  assert.equal(insights.coverage.read, 1);
  assert.equal(insights.coverage.failed, 0);
  assert.equal(insights.turns.total, 2);
  const chunks = seen.filter((url) => url.searchParams.get("turnChunk") === "1");
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]!.searchParams.get("sessionId"), "session-big");
  assert.equal(chunks[0]!.searchParams.get("turnTo"), "20");
  assert.equal(chunks[1]!.searchParams.has("turnTo"), false);
  assert.ok(seen.every((url) => url.pathname === "/api/observability/agent-runs"));
});

test("readTraces retries a rate-limited or unavailable trace read once", async () => {
  const attempts = new Map<string, number>();
  const request = requestFixture((url) => {
    const id = url.searchParams.get("runId")!;
    const attempt = (attempts.get(id) ?? 0) + 1;
    attempts.set(id, attempt);
    if (id === "busy" && attempt === 1)
      return new Response("", { status: 429, headers: { "retry-after": "0.01" } });
    if (id === "down") return new Response("", { status: 503 });
    return Response.json(trace([failingTurn]));
  });
  const c = config({ telemetry: { traces: { maxRuns: 2, concurrency: 1 } } });
  const insights = await readTraces(
    c,
    [run("busy", { createdAt: 2 }), run("down", { createdAt: 1 })],
    { from: 1, to: 2 },
    request,
  );
  assert.deepEqual(Object.fromEntries(attempts), { busy: 2, down: 2 });
  assert.equal(insights.coverage.read, 1);
  assert.deepEqual(insights.coverage.reasons, ["1× HTTP 503"]);
});

test("trace aggregation counts only turns that started inside the window", () => {
  const accumulator = new TraceAccumulator({
    from: Date.parse("2026-12-05T00:00:00.000Z") / 1000,
    to: Date.parse("2026-12-05T01:00:00.000Z") / 1000,
  });
  const before = { ...failingTurn, id: "before", startedAt: "2026-12-04T23:59:59.000Z" };
  const inside = { ...failingTurn, id: "inside", startedAt: "2026-12-05T00:30:00.000Z" };
  const after = { ...failingTurn, id: "after", startedAt: "2026-12-05T01:00:00.000Z" };
  assert.equal(accumulator.addRun(run("one"), trace([before, inside, after])), "read");
  const insights = accumulator.insights(
    { from: 1, to: 2 },
    { runs: 1, requested: 1, unavailable: 0, failed: 0, truncated: false, reasons: [] },
  );
  assert.equal(insights.coverage.read, 1);
  assert.equal(insights.turns.total, 1);
  assert.deepEqual(insights.tools.find((tool) => tool.name === "git__gh")!.statuses, {
    failed: 1,
    completed: 1,
  });
});
