import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { renderProgress } from "../release/action-runner.mjs";
import { summarize, type JobResult, type TrialResult } from "./core/result.ts";
import { buildJobStatus, JobsRegistry } from "./jobs-registry.ts";

function makeTrial(overrides: Partial<TrialResult> = {}): TrialResult {
  return {
    task: "fix-git",
    attempt: 1,
    harness: "eve",
    model: "openai/gpt-5",
    reward: 1,
    agent: { status: "completed", exitCode: 0, durationMs: 12_000 },
    verifier: { status: "completed", exitCode: 0, durationMs: 1_000 },
    usage: { inputTokens: 1200, outputTokens: 300, cachedTokens: 0 },
    startedAt: "2026-12-11T00:00:00.000Z",
    finishedAt: "2026-12-11T00:00:12.000Z",
    ...overrides,
  };
}

test("JobsRegistry emits trials, finished, failed, and harness so renderProgress renders local runs", async () => {
  const registry = new JobsRegistry();
  let finishRun!: (result: JobResult) => void;
  let reportTrial!: (trial: TrialResult, resumed: boolean) => void;

  registry.start({
    job: "local-1",
    harness: "eve",
    tasks: ["fix-git", "fix-sql"],
    attempts: 1,
    concurrency: 1,
    run: ({ onTrial }) => {
      reportTrial = onTrial;
      return new Promise<JobResult>((resolve) => {
        finishRun = resolve;
      });
    },
  });

  const initial = await registry.status("local-1", "/nonexistent");
  assert.ok(initial);
  assert.equal(initial.state, "running");
  assert.equal(initial.harness, "eve");
  assert.equal(initial.done, 0);
  assert.equal(initial.failed, 0);
  assert.equal(initial.total, 2);
  assert.deepEqual(initial.running, ["fix-git#1"]);
  assert.equal(initial.trials.length, 1);
  assert.equal(initial.trials[0]!.task, "fix-git");
  assert.equal(initial.trials[0]!.attempt, 1);
  assert.equal(initial.trials[0]!.harness, "eve");
  assert.equal(initial.trials[0]!.phase, "running");
  assert.ok(initial.trials[0]!.phaseStartedAt);
  assert.deepEqual(initial.finished, []);

  // Regression: renderProgress previously rendered nothing for --execution local because
  // statusFromEntry omitted trials[] and finished[].
  const activeLines = renderProgress(initial, Date.parse("2026-12-11T00:00:15.000Z"));
  assert.ok(
    activeLines.some((line) => line.includes("running 1/1:")),
    `expected running section, got ${JSON.stringify(activeLines)}`,
  );
  assert.ok(
    activeLines.some((line) => line.includes("fix-git#1") && line.includes("running")),
    `expected active trial row, got ${JSON.stringify(activeLines)}`,
  );

  const failedTrial = makeTrial({
    task: "fix-git",
    attempt: 1,
    reward: null,
    agent: { status: "failed", exitCode: 1, durationMs: 2_000 },
    error: "setup failed",
  });
  reportTrial(failedTrial, false);

  const mid = await registry.status("local-1", "/nonexistent");
  assert.ok(mid);
  assert.equal(mid.done, 1);
  assert.equal(mid.failed, 1);
  assert.deepEqual(mid.running, ["fix-sql#1"]);
  assert.equal(mid.trials.length, 1);
  assert.equal(mid.trials[0]!.task, "fix-sql");
  assert.equal(mid.finished.length, 1);
  assert.equal(mid.finished[0]!.task, "fix-git");
  assert.equal(mid.finished[0]!.reward, null);
  assert.equal(mid.finished[0]!.error, "setup failed");

  const midLines = renderProgress(mid, Date.parse("2026-12-11T00:00:20.000Z"));
  assert.ok(midLines.some((line) => line.includes("completed 1/2:")));
  assert.ok(midLines.some((line) => line.includes("fix-git#1")));
  assert.ok(midLines.some((line) => line.includes("fix-sql#1")));

  const passedTrial = makeTrial({ task: "fix-sql", attempt: 1, reward: 1 });
  reportTrial(passedTrial, false);
  const trials = [failedTrial, passedTrial];
  finishRun({
    job: "local-1",
    harness: "eve",
    model: "openai/gpt-5",
    dataset: { name: "swe-lean", version: "1", commit: "abc" },
    trials,
    summary: summarize(trials),
  });
  await new Promise((resolve) => setImmediate(resolve));

  const done = await registry.status("local-1", "/nonexistent");
  assert.ok(done);
  assert.equal(done.state, "completed");
  assert.equal(done.done, 2);
  assert.equal(done.failed, 1);
  assert.deepEqual(done.running, []);
  assert.deepEqual(done.trials, []);
  assert.equal(done.finished.length, 2);
});

test("buildJobStatus derives running from trials, tags harness, and gates phaseStartedAt on phase", () => {
  const status = buildJobStatus({
    job: "j1",
    state: "running",
    harness: "codex",
    done: 1,
    failed: 0,
    total: 2,
    trials: [{ task: "t2", attempt: 2, phase: "agent running" }],
    finished: [
      {
        task: "t1",
        attempt: 1,
        reward: 1,
        agentStatus: "completed",
        durationMs: 5000,
      },
    ],
    phaseStartedAt: "2026-12-11T00:00:00.000Z",
  });
  assert.deepEqual(status.running, ["t2#2"]);
  assert.equal(status.trials[0]!.harness, "codex");
  assert.equal(status.finished[0]!.harness, "codex");
  assert.equal(status.phase, undefined);
  assert.equal(status.phaseStartedAt, undefined);
});

test("statusFromDisk populates harness, finished, and failed for completed jobs and harness for incomplete jobs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const completedDir = join(root, "done-job");
  await mkdir(completedDir, { recursive: true });
  const trials = [
    makeTrial({ task: "t1", attempt: 1, reward: 1 }),
    makeTrial({
      task: "t2",
      attempt: 1,
      reward: null,
      agent: { status: "failed", exitCode: 1, durationMs: 1000 },
    }),
  ];
  const result: JobResult = {
    job: "done-job",
    harness: "pi",
    model: "openai/gpt-5",
    dataset: { name: "swe-lean", version: "1", commit: "abc" },
    trials,
    summary: summarize(trials),
  };
  await writeFile(join(completedDir, "result.json"), JSON.stringify(result));

  const registry = new JobsRegistry();
  const completed = await registry.status("done-job", completedDir);
  assert.ok(completed);
  assert.equal(completed.state, "completed");
  assert.equal(completed.harness, "pi");
  assert.equal(completed.done, 2);
  assert.equal(completed.failed, 1);
  assert.equal(completed.finished.length, 2);
  assert.equal(completed.finished[0]!.harness, "pi");
  assert.deepEqual(completed.trials, []);
  assert.deepEqual(completed.running, []);

  const incompleteDir = join(root, "partial-job");
  await mkdir(join(incompleteDir, "t1", "1"), { recursive: true });
  await writeFile(
    join(incompleteDir, "job.json"),
    JSON.stringify({ harness: "opencode", tasks: ["t1", "t2"], attempts: 1 }),
  );
  await writeFile(join(incompleteDir, "t1", "1", "trial.json"), JSON.stringify(trials[0]));

  const incomplete = await registry.status("partial-job", incompleteDir);
  assert.ok(incomplete);
  assert.equal(incomplete.state, "incomplete");
  assert.equal(incomplete.harness, "opencode");
  assert.equal(incomplete.done, 1);
  assert.equal(incomplete.total, 2);
  assert.deepEqual(incomplete.trials, []);
  assert.deepEqual(incomplete.finished, []);
});
