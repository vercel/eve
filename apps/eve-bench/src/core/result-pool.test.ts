import assert from "node:assert/strict";
import test from "node:test";

import { canPoolResults, poolJobResults } from "./result-pool.ts";
import type { JobResult } from "./result.ts";

const revA = "a".repeat(40);
const revB = "b".repeat(40);

function makeResult(
  harness: string,
  {
    job = `ci-${harness}-1`,
    runId = "100",
    revision = revA,
    rewards = [1, 0],
    vcpus = 4,
    settings = { version: "2.4.2", reasoning: "low" },
    subjectEve,
  }: {
    job?: string;
    runId?: string;
    revision?: string;
    rewards?: readonly number[];
    vcpus?: number;
    settings?: Record<string, string>;
    subjectEve?: { readonly spec: string; readonly sha256?: string };
  } = {},
): JobResult {
  const trials = rewards.map((reward, index) => ({
    task: "t1",
    attempt: index + 1,
    harness,
    model: "anthropic/claude-sonnet-5.5",
    reward,
    agent: { status: "completed" as const, exitCode: 0, durationMs: 10_000 + index * 1000 },
    verifier: { status: "completed" as const, exitCode: 0, durationMs: 100 },
    usage: { inputTokens: 1000, outputTokens: 100, cachedTokens: 500 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:10.000Z",
  }));
  const provenance: {
    -readonly [K in keyof NonNullable<JobResult["provenance"]>]: NonNullable<
      JobResult["provenance"]
    >[K];
  } = {
    source: { repository: "vercel/eve", revision, path: "apps/bench-agent" },
    run: {
      repository: "vercel/eve",
      id: runId,
      attempt: 1,
      url: `https://github.com/vercel/eve/actions/runs/${runId}`,
    },
    execution: {
      attempts: trials.length,
      concurrency: 16,
      nativeBuild: false,
      topology: "sandbox-per-trial",
      snapshot: true,
      vcpus,
    },
    modelVersion: { id: "anthropic/claude-sonnet-5.5", released: "2026-09-28" },
    harness: settings,
    harnessSettings: settings,
    verifiers: { t1: "sha256:v1" },
  };
  if (subjectEve) provenance.subjectEve = subjectEve;
  return {
    job,
    dataset: { name: "swe-lean", version: "v3", commit: "c".repeat(40) },
    harness,
    model: "anthropic/claude-sonnet-5.5",
    trials,
    summary: {
      tasks: 1,
      attempts: trials.length,
      resolved: rewards.filter((r) => r >= 1).length,
      gaps: 0,
      meanReward: rewards.reduce((a, b) => a + b, 0) / rewards.length,
    },
    provenance,
  };
}

test("canPoolResults pools pinned peer CLIs across agent commits, but restricts eve to one source revision", () => {
  const opencode1 = makeResult("opencode", { job: "ci-1", runId: "1", revision: revA });
  const opencode2 = makeResult("opencode", { job: "ci-2", runId: "2", revision: revB });
  assert.equal(canPoolResults(opencode1, opencode2), true);

  const eve1 = makeResult("eve", {
    job: "ci-1",
    runId: "1",
    revision: revA,
    settings: { eve: "installed@1.0.0" },
  });
  const eve2Same = makeResult("eve", {
    job: "ci-2",
    runId: "2",
    revision: revA,
    settings: { eve: "installed@1.0.0" },
  });
  const eve2Diff = makeResult("eve", {
    job: "ci-3",
    runId: "3",
    revision: revB,
    settings: { eve: "installed@1.0.0" },
  });
  assert.equal(canPoolResults(eve1, eve2Same), true);
  assert.equal(canPoolResults(eve1, eve2Diff), false);

  const differentSettings = makeResult("opencode", {
    job: "ci-4",
    runId: "4",
    settings: { version: "2.5.0", reasoning: "low" },
  });
  const differentVcpus = makeResult("opencode", { job: "ci-5", runId: "5", vcpus: 8 });
  assert.equal(canPoolResults(opencode1, differentSettings), false);
  assert.equal(canPoolResults(opencode1, differentVcpus), false);
});

test("poolJobResults combines trials with sequential attempt indices, deduplicates identical runs, and records pooledRuns", () => {
  const r1 = makeResult("opencode", { job: "ci-2", runId: "200", revision: revB, rewards: [1, 1] });
  const r2 = makeResult("opencode", { job: "ci-1", runId: "100", revision: revA, rewards: [0, 1] });
  assert.equal(poolJobResults([r1]), r1, "singleton returns input untouched");

  const pooled = poolJobResults([r1, r1, r2]);
  assert.equal(pooled.trials.length, 4);
  assert.deepEqual(
    pooled.trials.map((t) => [t.attempt, t.reward]),
    [
      [1, 1],
      [2, 1],
      [3, 0],
      [4, 1],
    ],
  );
  assert.equal(pooled.summary.resolved, 3);
  assert.equal(pooled.summary.attempts, 4);
  assert.equal(pooled.provenance?.execution.attempts, 4);
  assert.deepEqual(
    pooled.provenance?.pooledRuns?.map((run) => [run.runId, run.attempts]),
    [
      ["200", 2],
      ["100", 2],
    ],
  );
});

test("canPoolResults rejects runs with different execution attempt counts", () => {
  const threeAttempts = makeResult("opencode", { job: "run-3", rewards: [1, 0, 1] });
  const fiveAttempts = makeResult("opencode", { job: "run-5", rewards: [1, 0, 1, 0, 1] });
  assert.equal(canPoolResults(threeAttempts, fiveAttempts), false);
});

test("canPoolResults requires matching subjectEve spec and sha256 even for peer harnesses", () => {
  const urlA = makeResult("claude-code", {
    job: "auth-1",
    runId: "1",
    subjectEve: { spec: "https://pkg.eve.dev/aaa/eve.tgz" },
  });
  const urlASame = makeResult("claude-code", {
    job: "auth-2",
    runId: "2",
    revision: revB,
    subjectEve: { spec: "https://pkg.eve.dev/aaa/eve.tgz" },
  });
  const urlB = makeResult("claude-code", {
    job: "auth-3",
    runId: "3",
    subjectEve: { spec: "https://pkg.eve.dev/bbb/eve.tgz" },
  });
  const tgzA = makeResult("claude-code", {
    job: "auth-4",
    runId: "4",
    subjectEve: { spec: "file:/tmp/eve-subject/eve.tgz", sha256: "111" },
  });
  const tgzB = makeResult("claude-code", {
    job: "auth-5",
    runId: "5",
    subjectEve: { spec: "file:/tmp/eve-subject/eve.tgz", sha256: "222" },
  });
  const none = makeResult("claude-code", { job: "auth-6", runId: "6" });

  assert.equal(canPoolResults(urlA, urlASame), true);
  assert.equal(canPoolResults(urlA, urlB), false);
  assert.equal(canPoolResults(tgzA, tgzB), false);
  assert.equal(canPoolResults(urlA, none), false);

  const peerRootPath = {
    ...urlASame,
    provenance: {
      ...urlASame.provenance!,
      source: { ...urlASame.provenance!.source!, path: "." },
    },
  };
  assert.equal(canPoolResults(urlA, peerRootPath), true);

  const eveA = makeResult("eve", { job: "eve-1", runId: "10" });
  const eveOtherPath = {
    ...makeResult("eve", { job: "eve-2", runId: "11" }),
    provenance: {
      ...eveA.provenance!,
      source: { ...eveA.provenance!.source!, path: "apps/other-agent" },
    },
  };
  assert.equal(canPoolResults(eveA, eveOtherPath), false);
});
