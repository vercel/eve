import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAgentTelemetry } from "./agent-result.ts";
import { contenderModels, describeEve, describeModels, modelIssues } from "./recorded-models.ts";
import type { JobResult, RecordedModels } from "./result.ts";

const SOL = "openai/gpt-5.6-sol-fast";
const OPUS = "anthropic/claude-opus-4.8";

function job(
  name: string,
  path: string,
  models: RecordedModels | undefined,
  settings = {},
): JobResult {
  const trials = [1, 2].map((attempt) => {
    const entry: {
      task: string;
      attempt: number;
      harness: string;
      model: string;
      reward: number;
      agent: { status: "completed"; exitCode: number; durationMs: number };
      verifier: { status: "completed"; exitCode: number; durationMs: number };
      models?: RecordedModels;
      startedAt: string;
      finishedAt: string;
    } = {
      task: "task",
      attempt,
      harness: name,
      model: "none",
      reward: 1,
      agent: { status: "completed", exitCode: 0, durationMs: 1 },
      verifier: { status: "completed", exitCode: 0, durationMs: 1 },
      startedAt: "2026-09-25T00:00:00.000Z",
      finishedAt: "2026-09-25T00:00:01.000Z",
    };
    if (models) entry.models = models;
    return entry;
  });
  return {
    job: `job-${name}`,
    dataset: { name: "d", version: "1", commit: "c" },
    harness: name,
    model: "none",
    trials,
    summary: { tasks: 1, attempts: 2, resolved: 2, meanReward: 1 },
    provenance: {
      source: { repository: "o/r", revision: "a".repeat(40), path },
      execution: { attempts: 2, concurrency: 1, nativeBuild: false },
      harness: {},
      harnessSettings: settings,
      verifiers: {},
    },
  };
}

const direct = job("d0", "agents/d0", { root: [OPUS], delegates: {} });
const viaV = job("v", "agents/v", { root: [SOL], delegates: { d0: [OPUS] } });
const subagents = job("v2[V2_DELEGATION=subagents]", "agents/v2", {
  root: [SOL],
  delegates: { d0: [OPUS] },
});
// Capability calls run d0's tools without a d0 model session.
const capabilities = job("v2[V2_DELEGATION=capabilities]", "agents/v2", {
  root: [SOL],
  delegates: { d0: [] },
});

test("fixed parents and one model per agent are compatible; a direct agent may use its own model", () => {
  assert.deepEqual(modelIssues([direct, viaV, subagents, capabilities]), []);
});

test("a delegating parent on another model is a mismatch", () => {
  const other = job("v2[V2_DELEGATION=subagents]", "agents/v2", {
    root: ["openai/other"],
    delegates: { d0: [OPUS] },
  });
  assert.deepEqual(modelIssues([viaV, other]), [
    { job: other.job, message: `parent model openai/other differs from ${SOL} in job-v.` },
  ]);
});

test("one agent running different models directly and as a delegate is a mismatch", () => {
  const sonnetChild = job("v", "agents/v", { root: [SOL], delegates: { d0: ["anthropic/other"] } });
  assert.deepEqual(modelIssues([direct, sonnetChild]), [
    { job: "job-v", message: `d0 ran anthropic/other but ${OPUS} in job-d0.` },
  ]);
});

test("a root agent with its own agent-env is its own configuration and may run another model", () => {
  const OPUS_NEXT = "anthropic/claude-opus-5.5";
  const contender = `d0[D0_MODEL_ID=${OPUS_NEXT}]`;
  const variant = {
    ...job(
      "eve",
      "agents/d0",
      { root: [OPUS_NEXT], delegates: {} },
      { agentEnv: JSON.stringify({ D0_MODEL_ID: OPUS_NEXT }) },
    ),
    job: "job-d0-next",
    contender,
  };
  assert.deepEqual(modelIssues([direct, variant]), []);
  // Without a declared agent-env the same pair is one agent on two models.
  const undeclared = { ...variant, provenance: { ...variant.provenance!, harnessSettings: {} } };
  assert.deepEqual(modelIssues([direct, undeclared]), [
    { job: "job-d0-next", message: `d0 ran ${OPUS_NEXT} but ${OPUS} in job-d0.` },
  ]);
  // The variant's configuration still has to be consistent with itself, and delegates stay gated by name.
  const drifting = {
    ...viaV,
    job: "job-v-next",
    trials: viaV.trials.map((trial) => ({
      ...trial,
      models: { root: [SOL], delegates: { d0: [OPUS_NEXT] } },
    })),
  };
  assert.deepEqual(modelIssues([direct, variant, drifting]), [
    { job: "job-v-next", message: `d0 ran ${OPUS_NEXT} but ${OPUS} in job-d0.` },
  ]);
});

test("a contender without recorded models cannot be compared on the none label", () => {
  assert.deepEqual(modelIssues([direct, job("v", "agents/v", undefined)]), [
    { job: "job-v", message: "no recorded parent model." },
  ]);
  assert.deepEqual(modelIssues([job("a", "a", undefined), job("b", "b", undefined)]), []);
});

test("a contender that names its model is not required to record one", () => {
  // eve records its step models; opencode, pi, codex, and the rest record none.
  const eveApp = { ...job("eve", "packages/eve", { root: [SOL], delegates: {} }), model: SOL };
  const opencode = { ...job("opencode", "agent", undefined), model: SOL };
  assert.deepEqual(modelIssues([eveApp, opencode]), []);
  assert.deepEqual(modelIssues([direct, opencode]), []);
});

test("recorded models and installed eve render per agent service", () => {
  assert.equal(describeModels(contenderModels(capabilities)), `v2: ${SOL}; d0: no model run`);
  assert.equal(describeModels(undefined), "not recorded");
  const settings = {
    eve: "installed@0.65.0",
    delegateEve: JSON.stringify({ d0: "installed@0.65.0-vmcp.5" }),
  };
  assert.equal(
    describeEve(job("v", "agents/v", undefined, settings)),
    "v: installed@0.65.0; d0: installed@0.65.0-vmcp.5",
  );
});

test("agent telemetry keeps bounded recorded models and drops malformed ones", () => {
  assert.deepEqual(
    parseAgentTelemetry({ models: { root: [SOL], delegates: { d0: [OPUS] } } }).models,
    {
      root: [SOL],
      delegates: { d0: [OPUS] },
    },
  );
  for (const models of [
    { root: "x" },
    { root: [1] },
    { root: [SOL], delegates: [] },
    { root: Array(17).fill(SOL) },
  ]) {
    assert.equal(parseAgentTelemetry({ models }).models, undefined);
  }
});
