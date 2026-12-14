import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentTelemetry } from "./agent-result.ts";
import {
  collectTrialMeasurement,
  isEfficiencySample,
  isMeasured,
  reachedModel,
} from "./measurement.ts";
import type { StepResult } from "./result.ts";

const ran = { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 0 };
const trial = (reward: number | null, status: string, usage?: typeof ran) => {
  const entry: {
    reward: number | null;
    agent: { status: string; exitCode: number; durationMs: number };
    usage?: typeof ran;
  } = {
    reward,
    agent: { status, exitCode: 0, durationMs: 1 },
  };
  if (usage) entry.usage = usage;
  return entry as Parameters<typeof isMeasured>[0];
};

test("timeouts, zero scores, and agent failures after a model call are measurements", () => {
  // pi in vercel/eve run 35782557149: agent timeouts at 900s/1200s with verifier reward 0 and no error.
  assert.equal(isMeasured(trial(0, "timeout")), true);
  assert.equal(isMeasured(trial(1, "timeout")), true);
  assert.equal(isMeasured(trial(0, "completed")), true);
  // pi in vercel/eve run 35869524793: Gemini finish_reason "other" after hundreds of thousands of
  // tokens, verifier reward 0. That is pi's loss, as SWE-bench and Harbor would score it.
  assert.equal(isMeasured(trial(0, "failed", ran)), true);
  assert.equal(isMeasured(trial(1, "failed", ran)), true);
});

test("skips, failures before any model call, and missing rewards are gaps", () => {
  assert.equal(isMeasured(trial(null, "failed", ran)), false, "verifier wrote no reward");
  assert.equal(
    isMeasured(trial(0, "failed")),
    false,
    "no model call: our setup, credentials, or adapter",
  );
  assert.equal(
    isMeasured(trial(0, "failed", { ...ran, inputTokens: 0 })),
    false,
    "a rejected first call",
  );
  assert.equal(isMeasured(trial(1, "skipped")), false);
  assert.equal(isMeasured(trial(null, "completed")), false);
  assert.equal(isMeasured(trial(Number.NaN, "completed")), false);
});

test("an explicit reachedModel signal counts without usage; false or absent falls back to usage", () => {
  const failedWithout = (reached?: boolean) => {
    const entry: {
      reward: number | null;
      agent: StepResult;
      usage?: Parameters<typeof isMeasured>[0]["usage"];
      reachedModel?: boolean;
    } = { ...trial(0, "failed") };
    if (reached !== undefined) entry.reachedModel = reached;
    return entry;
  };
  assert.equal(reachedModel({ reachedModel: true }), true);
  assert.equal(reachedModel({ reachedModel: false }), false);
  assert.equal(
    reachedModel({ reachedModel: false, usage: ran }),
    true,
    "usage still proves a model call",
  );
  assert.equal(reachedModel({}), false);
  assert.equal(isMeasured(failedWithout(true)), true);
  assert.equal(isMeasured(failedWithout(false)), false);
  assert.equal(isMeasured(failedWithout()), false);
});

test("efficiency samples are measured trials whose agent completed or timed out", () => {
  assert.equal(isEfficiencySample(trial(0, "completed")), true);
  assert.equal(isEfficiencySample(trial(0, "timeout")), true);
  assert.equal(
    isEfficiencySample(trial(0, "failed", ran)),
    false,
    "a crash is a measured 0, not a fast run",
  );
  assert.equal(isMeasured(trial(0, "failed", ran)), true);
  assert.equal(isEfficiencySample(trial(null, "completed")), false);
  assert.equal(isEfficiencySample(trial(1, "skipped")), false);
});

const failed: StepResult = { status: "failed", exitCode: 1, durationMs: 100 };
const completed: StepResult = { status: "completed", exitCode: 0, durationMs: 100 };
const collect = (
  value: unknown,
  options: {
    agent?: StepResult;
    reward?: number | null;
    error?: string;
    forwardEnv?: Record<string, string>;
  } = {},
) =>
  collectTrialMeasurement({
    agent: failed,
    reward: 0,
    telemetry: parseAgentTelemetry(value),
    forwardEnv: {},
    ...options,
  });

test("the collector keeps the harness's reachedModel signal and scores a failure without usage as a measured 0", () => {
  const failure = { type: "runner.error", message: "stream ended early" };
  const measurement = collect({ status: "failed", failure, reachedModel: true });
  assert.deepEqual(measurement, {
    agent: failed,
    reward: 0,
    reachedModel: true,
    error: "Agent failed (runner.error): stream ended early",
  });
  assert.equal(isMeasured(measurement), true);
  for (const reachedModel of [false, "true", 1]) {
    const gap = collect({ status: "failed", failure, reachedModel });
    assert.equal("reachedModel" in gap, false, `${JSON.stringify(reachedModel)} is not a signal`);
    assert.equal(gap.reward, null);
  }
});

test("a benchmark-owned failure is a gap with a clear error, whatever the usage or agent status", () => {
  const failure = { type: "benchmark.responder", message: "simulated user could not reply" };
  for (const agent of [failed, completed, { ...failed, status: "timeout" as const }]) {
    for (const telemetry of [
      { failure, usage: ran },
      { failure, reachedModel: true },
      { failure },
    ]) {
      const measurement = collect(telemetry, { agent, reward: 1 });
      assert.equal(measurement.reward, null);
      assert.equal(
        measurement.agent,
        agent,
        "the benchmark's failure does not relabel the agent step",
      );
      assert.equal(isMeasured(measurement), false);
      assert.equal(
        measurement.error,
        "Benchmark failed (benchmark.responder): simulated user could not reply; the failure is the benchmark's, so the trial is not a measurement",
      );
    }
  }
  // Harness failures keep the rule: after a model call they are measured.
  assert.equal(
    collect({ failure: { type: "runner.benchmark", message: "x" }, usage: ran }).reward,
    0,
  );
});

test("an exit-0 run whose result.json reports a failure is recorded as a failed agent", () => {
  // claude-code is_error and opencode provider errors exit 0 but write status failed.
  const measured = collect(
    { status: "failed", failure: { type: "runner.error", message: "is_error" }, usage: ran },
    { agent: completed },
  );
  assert.deepEqual(measured.agent, { ...completed, status: "failed" });
  assert.equal(measured.reward, 0);
  assert.equal(isMeasured(measured), true);
  assert.equal(isEfficiencySample(measured), false);
  const gap = collect({ status: "failed" }, { agent: completed });
  assert.equal(gap.agent.status, "failed");
  assert.equal(gap.reward, null);
  // A clean result.json keeps the completed step.
  assert.equal(collect({ status: "completed", usage: ran }, { agent: completed }).agent, completed);
});

test("a runner error survives an agent failure with no telemetry; the agent's context is appended", () => {
  const error = "verifying: upload /tests failed";
  assert.deepEqual(collect({}, { error }), {
    agent: failed,
    reward: null,
    error: `${error}; Agent failed (exit code 1); no model call completed, so the trial is not a measurement`,
  });
  assert.equal(
    collect({ failure: { type: "runner.error", message: "boom" }, usage: ran }, { error }).error,
    `${error}; Agent failed (runner.error): boom`,
  );
  assert.equal(collect({}, { agent: completed, error }).error, error);
  assert.equal(
    collect(
      {},
      { error: "key sk-secret leaked", forwardEnv: { KEY: "sk-secret" } },
    ).error?.startsWith("key [REDACTED] leaked; "),
    true,
  );
});

test("the collector carries compaction metrics into the measurement", () => {
  const compaction = {
    count: 1,
    failed: 0,
    triggerTokens: [90_000],
    latencyMs: [1500],
    postCompaction: { steps: 5, inputTokens: 30_000, cachedTokens: 20_000 },
    overflowErrors: 0,
  };
  assert.deepEqual(collect({ status: "completed", usage: ran, compaction }).compaction, compaction);
  assert.equal("compaction" in collect({ status: "completed", usage: ran }), false);
});
