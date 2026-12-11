import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseAgentTelemetry, readAgentTelemetry } from "./agent-result.ts";

const telemetry = {
  usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  sessionMetrics: [{ toolCallsPerTurn: [0, 3, 1] }],
};

test("agent telemetry preserves measured zeros and per-turn samples", () => {
  assert.deepEqual(parseAgentTelemetry(telemetry), telemetry);
  const parsed = parseAgentTelemetry(telemetry);
  assert.notEqual(
    parsed.sessionMetrics?.[0]?.toolCallsPerTurn,
    telemetry.sessionMetrics[0]!.toolCallsPerTurn,
  );
});

test("missing or malformed telemetry is not invented as zero", () => {
  for (const value of [
    null,
    [],
    "text",
    {},
    { usage: {} },
    { usage: { inputTokens: "10" } },
    { usage: { inputTokens: -1 } },
    { usage: { inputTokens: Infinity } },
  ]) {
    assert.deepEqual(parseAgentTelemetry(value), {});
  }
  for (const value of [
    {},
    null,
    "text",
    { toolCallsPerTurn: [null] },
    { toolCallsPerTurn: [-1] },
    { toolCallsPerTurn: [1.5] },
    { toolCallsPerTurn: [NaN] },
    { toolCallsPerTurn: [Infinity] },
  ]) {
    assert.deepEqual(parseAgentTelemetry({ sessionMetrics: [value] }), {});
  }
  assert.deepEqual(
    parseAgentTelemetry({ sessionMetrics: Array(101).fill({ toolCallsPerTurn: [] }) }),
    {},
  );
  assert.deepEqual(
    parseAgentTelemetry({ sessionMetrics: [{ toolCallsPerTurn: Array(10_001).fill(0) }] }),
    {},
  );
});

test("unreported cost stays absent instead of becoming a measured zero", () => {
  assert.deepEqual(
    parseAgentTelemetry({ usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 1 } }),
    {
      usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 1 },
    },
  );
  assert.deepEqual(parseAgentTelemetry({ usage: { inputTokens: 10, costUsd: -1 } }), {});
});

test("valid fields survive independently of missing or invalid companion metrics", () => {
  assert.deepEqual(
    parseAgentTelemetry({ usage: telemetry.usage, sessionMetrics: [{ toolCallsPerTurn: [-1] }] }),
    { usage: telemetry.usage },
  );
  assert.deepEqual(parseAgentTelemetry({ sessionMetrics: telemetry.sessionMetrics, usage: {} }), {
    sessionMetrics: telemetry.sessionMetrics,
  });
});

test("structured failures retain only type and message without inventing usage", () => {
  const failure = { type: "runner.error", message: "Provider rejected the request" };
  assert.deepEqual(
    parseAgentTelemetry({
      failure: { ...failure, stack: "private stack", headers: { authorization: "secret" } },
      usage: {},
      transcript: ["private transcript"],
      request: { body: "private request" },
    }),
    { failure },
  );
  assert.deepEqual(parseAgentTelemetry({ ...telemetry, failure }), { ...telemetry, failure });
});

test("structured status is validated independently of diagnostics and metrics", () => {
  for (const status of ["completed", "failed"]) {
    assert.deepEqual(parseAgentTelemetry({ status }), { status });
    assert.deepEqual(parseAgentTelemetry({ status, usage: {}, sessionMetrics: [{}] }), { status });
    const failure = { type: "fatal", message: "Provider rejected the request" };
    assert.deepEqual(parseAgentTelemetry({ status, failure }), { status, failure });
  }
  for (const status of [null, [], {}, 1, true, "", "FAILED", " failed ", "unknown", "timeout"]) {
    assert.deepEqual(parseAgentTelemetry({ ...telemetry, status }), telemetry);
  }
});

test("malformed or oversized failures do not discard valid telemetry or fatal status", () => {
  for (const failure of [
    null,
    [],
    "raw error",
    {},
    { type: "runner.error" },
    { message: "error" },
    { type: 1, message: "error" },
    { type: "runner.error", message: { error: "nested" } },
    { type: "", message: "error" },
    { type: "runner.error", message: " \n\t" },
    { type: "runner.error", message: "x".repeat(8 * 1024 * 1024) },
    { type: "x".repeat(8 * 1024 * 1024), message: "error" },
    { type: "runner.error", message: "😀".repeat(2 * 1024 * 1024) },
  ]) {
    assert.deepEqual(parseAgentTelemetry({ ...telemetry, failure }), telemetry);
    assert.deepEqual(parseAgentTelemetry({ ...telemetry, status: "failed", failure }), {
      ...telemetry,
      status: "failed",
    });
  }
});

test("failure strings remain intact for redaction before diagnostic truncation", () => {
  const failure = { type: " runner.error ", message: `  ${"x".repeat(2048)}secret\nvalue  ` };
  assert.deepEqual(parseAgentTelemetry({ failure }), { failure });
});

test("reads bounded regular agent results without following links", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-agent-result-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "result.json");
  assert.deepEqual(await readAgentTelemetry(path), {});
  await writeFile(path, JSON.stringify(telemetry));
  assert.deepEqual(await readAgentTelemetry(path), telemetry);
  assert.deepEqual(await readAgentTelemetry(dir), {});
  if (process.platform !== "win32") {
    const link = join(dir, "linked.json");
    await symlink(path, link);
    assert.deepEqual(await readAgentTelemetry(link), {});
  }
  const failure = { type: "runner.error", message: "Provider error" };
  const json = JSON.stringify({ failure, usage: {}, transcript: "ignored" });
  const boundedJson = json.padEnd(8 * 1024 * 1024, " ");
  await writeFile(path, boundedJson);
  assert.deepEqual(await readAgentTelemetry(path), { failure });
  await writeFile(path, `${boundedJson} `);
  assert.deepEqual(await readAgentTelemetry(path), {});
  await writeFile(path, "{");
  assert.deepEqual(await readAgentTelemetry(path), {});
  await truncate(path, 8 * 1024 * 1024 + 1);
  assert.deepEqual(await readAgentTelemetry(path), {});
});

test("reachedModel is kept only as an explicit true", () => {
  assert.deepEqual(parseAgentTelemetry({ reachedModel: true }), { reachedModel: true });
  for (const reachedModel of [false, "true", 1, null, {}]) {
    assert.deepEqual(parseAgentTelemetry({ reachedModel }), {}, JSON.stringify(reachedModel));
  }
  assert.deepEqual(
    parseAgentTelemetry({ status: "failed", reachedModel: true, usage: { inputTokens: 0 } }),
    {
      status: "failed",
      reachedModel: true,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    },
  );
});

test("overhead fields are validated one by one, so a bad field is unavailable without hiding the others", () => {
  const overhead = {
    firstStepInputTokens: 8499,
    modelSteps: 0,
    toolCalls: { bash: 2, "d0-fixture__execute_sql": 0 },
  };
  assert.deepEqual(parseAgentTelemetry({ overhead }).overhead, overhead);
  assert.deepEqual(
    parseAgentTelemetry({
      overhead: { firstStepInputTokens: -1, modelSteps: 3, toolCalls: { bash: 1.5 } },
    }).overhead,
    { modelSteps: 3 },
  );
  assert.deepEqual(
    parseAgentTelemetry({
      overhead: { firstStepInputTokens: "10", modelSteps: null, toolCalls: { "": 1 } },
    }),
    {},
  );
  assert.deepEqual(parseAgentTelemetry({ overhead: [] }), {});
  const tooMany = Object.fromEntries(
    Array.from({ length: 201 }, (_, index) => [`tool_${index}`, 1]),
  );
  assert.deepEqual(
    parseAgentTelemetry({ overhead: { modelSteps: 1, toolCalls: tooMany } }).overhead,
    { modelSteps: 1 },
  );
});

test("compaction metrics are parsed whole and dropped when any required field is invalid", () => {
  const compaction = {
    count: 2,
    failed: 1,
    triggerTokens: [90_000, 91_500],
    latencyMs: [1200, 800.5],
    postCompaction: { steps: 7, inputTokens: 40_000, cachedTokens: 12_000 },
    overflowErrors: 0,
  };
  assert.deepEqual(parseAgentTelemetry({ compaction }).compaction, compaction);
  const withMalformed = { ...compaction, malformedEvents: 2 };
  assert.deepEqual(parseAgentTelemetry({ compaction: withMalformed }).compaction, withMalformed);
  const invalid = [
    { ...compaction, malformedEvents: -1 },
    { ...compaction, count: -1 },
    { ...compaction, failed: 1.5 },
    { ...compaction, triggerTokens: [1.5] },
    { ...compaction, triggerTokens: "90000" },
    { ...compaction, latencyMs: [-1] },
    { ...compaction, latencyMs: [Number.POSITIVE_INFINITY] },
    { ...compaction, triggerTokens: Array.from({ length: 10_001 }, () => 1) },
    { ...compaction, postCompaction: { steps: 7, inputTokens: 1 } },
    { ...compaction, postCompaction: null },
    { ...compaction, overflowErrors: undefined },
  ];
  for (const value of invalid) {
    assert.deepEqual(parseAgentTelemetry({ compaction: value }), {}, JSON.stringify(value));
  }
  assert.deepEqual(parseAgentTelemetry({ compaction: [] }), {});
});
