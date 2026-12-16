import assert from "node:assert/strict";
import { test } from "node:test";

import {
  hodgesLehmann,
  holm,
  pairedResolveInterval,
  signedRanks,
  signFlipP,
  summarizeComparison,
} from "./comparison-statistics.ts";
import { summarize, type JobResult, type TrialResult } from "./result.ts";

function job(
  contender: string,
  tasks: number,
  measure: (
    task: number,
    attempt: number,
  ) => { reward: number; costUsd: number; inputTokens: number; durationMs: number },
): JobResult {
  const trials = Array.from({ length: tasks }, (_, task) =>
    Array.from({ length: 3 }, (_, attempt): TrialResult => {
      const value = measure(task, attempt);
      return {
        task: `task-${String(task).padStart(2, "0")}`,
        attempt: attempt + 1,
        harness: "eve",
        model: "none",
        reward: value.reward,
        agent: { status: "completed", exitCode: 0, durationMs: value.durationMs },
        verifier: { status: "completed", exitCode: 0, durationMs: 1 },
        usage: {
          inputTokens: value.inputTokens,
          outputTokens: 1,
          cachedTokens: value.inputTokens / 2,
          costUsd: value.costUsd,
        },
        startedAt: "2026-09-25T00:00:00.000Z",
        finishedAt: "2026-09-25T00:00:01.000Z",
      };
    }),
  ).flat();
  return {
    job: contender,
    harness: "eve",
    contender,
    model: "none",
    dataset: { name: "d", version: "1", commit: "c" },
    trials,
    summary: summarize(trials),
  };
}

test("the sign-flip test is exact over tasks and ignores tied tasks", () => {
  assert.equal(signFlipP([1, 1, 1, 1]), 2 / 16);
  assert.equal(signFlipP([1, 1, 1, 1, 0, 0]), 2 / 16);
  assert.equal(signFlipP([1, -1]), 1);
  assert.equal(signFlipP([0, 0, 0]), 1);
  assert.equal(signFlipP([1]), null);
  // Beyond the exact limit the seeded Monte Carlo estimate is stable and never zero.
  const many = Array.from({ length: 20 }, () => 1);
  assert.equal(signFlipP(many), signFlipP(many));
  assert.ok(signFlipP(many)! > 0 && signFlipP(many)! < 0.001);
});

test("Holm adjusts step-down, stays monotone, and leaves missing values out of the family", () => {
  assert.deepEqual(holm([0.01, 0.04, null, 0.03]), [0.03, 0.06, null, 0.06]);
  assert.deepEqual(holm([0.5, 0.9]), [1, 1]);
  assert.deepEqual(holm([]), []);
});

test("a contender at half the baseline cost on every task reads 0.50x, better, with a tight interval", () => {
  const baseline = job("d0", 12, (task) => ({
    reward: 1,
    costUsd: 1 + task,
    inputTokens: 1000 * (task + 1),
    durationMs: 10_000,
  }));
  const cheaper = job("v2", 12, (task, attempt) => ({
    reward: task < 4 && attempt === 0 ? 0 : 1,
    costUsd: (1 + task) / 2,
    inputTokens: 1000 * (task + 1),
    durationMs: 10_000,
  }));
  const summary = summarizeComparison([baseline, cheaper], ["d0", "v2"]);
  const effect = (metric: string) => summary.effects.find((row) => row.metric === metric)!;

  const cost = effect("costUsd");
  assert.equal(cost.tasks, 12);
  assert.deepEqual([cost.better, cost.worse], [12, 0]);
  assert.ok(Math.abs(cost.effect!.estimate - 0.5) < 1e-12);
  assert.ok(
    Math.abs(cost.effect!.low! - 0.5) < 1e-12 && Math.abs(cost.effect!.high! - 0.5) < 1e-12,
  );
  assert.equal(cost.p, 2 / 4096);
  assert.equal(cost.verdict, "better");

  const tokens = effect("inputTokens");
  assert.deepEqual(
    [tokens.better, tokens.worse, tokens.p, tokens.verdict],
    [0, 0, 1, "inconclusive"],
  );

  // Four tasks lose one of three attempts: −1/9 of a point on average, and only 4 differing tasks.
  const rate = effect("resolveRate");
  assert.ok(Math.abs(rate.effect!.estimate + 4 / 36) < 1e-12);
  assert.deepEqual([rate.better, rate.worse, rate.p, rate.verdict], [0, 4, 2 / 16, "inconclusive"]);

  const [d0, v2] = summary.scores;
  assert.deepEqual([d0!.resolved, v2!.resolved, v2!.attempts], [36, 32, 36]);
  assert.equal(v2!.costPerResolvedUsd, v2!.costUsd! / 32);
  assert.equal(v2!.cachedShare, 0.5);
  assert.deepEqual(
    summary.tasks.map((row) => row.spread),
    [...Array(4).fill("mixed"), ...Array(8).fill("all resolved")],
  );
  assert.deepEqual(summarizeComparison([baseline, cheaper], ["d0", "v2"]), summary);
});

test("tasks with a zero on either side are left out of a ratio instead of reading as infinite", () => {
  const baseline = job("a", 3, (task) => ({
    reward: 0,
    costUsd: task === 0 ? 0 : 2,
    inputTokens: 10,
    durationMs: 1,
  }));
  const other = job("b", 3, () => ({ reward: 0, costUsd: 1, inputTokens: 10, durationMs: 1 }));
  const cost = summarizeComparison([baseline, other], ["a", "b"]).effects.find(
    (row) => row.metric === "costUsd",
  )!;
  assert.equal(cost.tasks, 2);
  assert.ok(Math.abs(cost.effect!.estimate - 0.5) < 1e-12);
  const summary = summarizeComparison([baseline, other], ["a", "b"]);
  assert.equal(summary.scores[0]!.costPerResolvedUsd, null);
  assert.deepEqual(
    summary.tasks.map((row) => row.spread),
    ["none resolved", "none resolved", "none resolved"],
  );
});

test("one outlying task cannot flip a ratio that holds on every other task", () => {
  const baseline = job("d0", 12, () => ({
    reward: 1,
    costUsd: 1,
    inputTokens: 100,
    durationMs: 1000,
  }));
  const pricier = job("v", 12, (task) => ({
    reward: 1,
    costUsd: task === 0 ? 0.01 : 1.2,
    inputTokens: 100,
    durationMs: 1000,
  }));
  const cost = summarizeComparison([baseline, pricier], ["d0", "v"]).effects.find(
    (row) => row.metric === "costUsd",
  )!;
  assert.deepEqual([cost.better, cost.worse], [1, 11]);
  assert.ok(Math.abs(cost.effect!.estimate - 1.2) < 1e-9);
  assert.ok(cost.p! < 0.05);
  assert.equal(cost.verdict, "worse");
});

test("signed ranks average ties and leave zeros unranked", () => {
  assert.deepEqual(signedRanks([0, -2, 1, 2, 0, 3]), [0, -2.5, 1, 2.5, 0, 4]);
  assert.equal(hodgesLehmann([1, 2, 3, 100]), 2.75);
});

test("a crash after a model call scores 0 but never makes latency, median cost, or ratios look efficient", () => {
  const steady = (task: number) => ({
    reward: 1,
    costUsd: 1 + task,
    inputTokens: 1000 * (task + 1),
    durationMs: 10_000,
  });
  const baseline = job("d0", 6, steady);
  const crashing = job("v2", 6, steady);
  // The first attempt at every task fails fast after one cheap model call; the verifier writes 0.
  const trials = crashing.trials.map((trial) =>
    trial.attempt === 1
      ? {
          ...trial,
          reward: 0,
          agent: { status: "failed" as const, exitCode: 1, durationMs: 100 },
          usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 0.01 },
        }
      : trial,
  );
  const summary = summarizeComparison(
    [baseline, { ...crashing, trials, summary: summarize(trials) }],
    ["d0", "v2"],
  );
  const effect = (metric: string) => summary.effects.find((row) => row.metric === metric)!;
  const score = summary.scores[1]!;
  assert.equal(score.resolved, 12, "the crash is a measured 0");
  assert.equal(effect("resolveRate").verdict, "worse");
  for (const metric of ["costUsd", "inputTokens", "latencyMs"]) {
    assert.equal(
      effect(metric).effect!.estimate,
      1,
      `${metric}: the completed attempts cost what the baseline's do`,
    );
    assert.equal(effect(metric).verdict, "inconclusive");
  }
  assert.equal(score.latencyP50Ms, 10_000);
  assert.equal(score.medianCostUsd, summary.scores[0]!.medianCostUsd);
  // Totals stay spend: the crashes' cost is counted.
  assert.equal(score.costUsd!.toFixed(2), (2 * 21 + 6 * 0.01).toFixed(2));
  assert.equal(summary.tasks[0]!.cells[1]!.costUsd!.toFixed(4), ((0.01 + 2) / 3).toFixed(4));
});

test("fractional rewards populate meanReward while preserving exact full-pass resolved counts", () => {
  const a = job("a", 6, () => ({ reward: 0.5, costUsd: 1, inputTokens: 100, durationMs: 1_000 }));
  const b = job("b", 6, (_, attempt) => ({
    reward: attempt === 0 ? 1 : 0.5,
    costUsd: 1,
    inputTokens: 100,
    durationMs: 1_000,
  }));
  const summary = summarizeComparison([a, b], ["a", "b"]);
  assert.equal(summary.scores[0]!.resolved, 0);
  assert.equal(summary.scores[0]!.meanReward.estimate, 0.5);
  assert.equal(summary.scores[1]!.resolved, 6);
  assert.ok(Math.abs(summary.scores[1]!.meanReward.estimate - 2 / 3) < 1e-12);
  assert.equal(summary.tasks[0]!.cells[0]!.meanReward, 0.5);
});

test("meanReward cell and interval treat null rewards consistently with resolveRate", () => {
  const trials: TrialResult[] = [
    "task-00",
    "task-01",
    "task-02",
    "task-03",
    "task-04",
    "task-05",
  ].flatMap((task) =>
    [1, null].map((reward, index) => ({
      task,
      attempt: index + 1,
      harness: "eve",
      model: "none",
      reward,
      agent: { status: "completed" as const, exitCode: 0, durationMs: 1_000 },
      verifier: { status: "completed" as const, exitCode: 0, durationMs: 1 },
      startedAt: "2026-09-25T00:00:00.000Z",
      finishedAt: "2026-09-25T00:00:01.000Z",
    })),
  );
  const partialJob: JobResult = {
    job: "a",
    harness: "eve",
    contender: "a",
    model: "none",
    dataset: { name: "d", version: "1", commit: "c" },
    trials,
    summary: summarize(trials),
  };
  const summary = summarizeComparison([partialJob], ["a"]);
  assert.equal(summary.scores[0]!.resolveRate.estimate, 0.5);
  assert.ok(
    summary.scores[0]!.resolveRate.low !== null && summary.scores[0]!.resolveRate.low < 0.5,
  );
  assert.ok(
    summary.scores[0]!.resolveRate.high !== null && summary.scores[0]!.resolveRate.high > 0.5,
  );
  assert.deepEqual(summary.scores[0]!.meanReward, summary.scores[0]!.resolveRate);
  assert.equal(summary.tasks[0]!.cells[0]!.meanReward, 0.5);
});

test("paired resolveRate and ratio intervals match dimension-tables and avoid small-sample false positives", () => {
  // Regression for swe-lean run 46167531832: 4 tasks tied at 5/5 and 3 active tasks leaning
  // negative (exact sign-flip p = 0.25) used to trigger a false-positive CI excluding 0 under
  // naive percentile bootstrapping. Both jobs compare and dimension tables now produce the exact
  // same pairedResolveInterval crossing 0.
  const makeJob = (contender: string, resolvedPerTask: readonly number[]): JobResult => {
    const trials: TrialResult[] = resolvedPerTask.flatMap((count, taskIndex) =>
      Array.from({ length: 5 }, (_, attempt): TrialResult => ({
        task: `t${taskIndex}`,
        attempt: attempt + 1,
        harness: "opencode",
        model: "none",
        reward: attempt < count ? 1 : 0,
        agent: { status: "completed", exitCode: 0, durationMs: 10_000 },
        verifier: { status: "completed", exitCode: 0, durationMs: 1 },
        usage: { inputTokens: 1000, outputTokens: 10, cachedTokens: 0, costUsd: 1 },
        startedAt: "2026-09-25T00:00:00.000Z",
        finishedAt: "2026-09-25T00:00:10.000Z",
      })),
    );
    return {
      job: contender,
      harness: "opencode",
      contender,
      model: "none",
      dataset: { name: "d", version: "1", commit: "c" },
      trials,
      summary: summarize(trials),
    };
  };
  const baselineCounts = [5, 5, 5, 5, 5, 5, 3];
  const candidateCounts = [5, 5, 5, 5, 4, 3, 0];
  const summary = summarizeComparison(
    [makeJob("base", baselineCounts), makeJob("cand", candidateCounts)],
    ["base", "cand"],
  );
  const rate = summary.effects.find((row) => row.metric === "resolveRate")!;
  const expected = pairedResolveInterval(
    new Map(candidateCounts.map((resolved, i) => [`t${i}`, { resolved, attempts: 5 }])),
    new Map(baselineCounts.map((resolved, i) => [`t${i}`, { resolved, attempts: 5 }])),
  );
  assert.ok(expected !== null);
  assert.equal(rate.effect!.low, expected[0]);
  assert.equal(rate.effect!.high, expected[1]);
  assert.ok(rate.effect!.low! < 0 && rate.effect!.high! > 0, "CI must cross 0");
  assert.equal(rate.verdict, "inconclusive");

  // Fewer than 5 shared tasks withholds the interval instead of emitting erratic bounds.
  const small = summarizeComparison(
    [makeJob("base", [5, 5, 5, 5]), makeJob("cand", [4, 4, 4, 4])],
    ["base", "cand"],
  );
  assert.equal(small.scores[0]!.resolveRate.low, null);
  assert.equal(small.scores[0]!.resolveRate.high, null);
  const smallRate = small.effects.find((row) => row.metric === "resolveRate")!;
  assert.equal(smallRate.effect!.low, null);
  assert.equal(smallRate.effect!.high, null);
  const smallLatency = small.effects.find((row) => row.metric === "latencyMs")!;
  assert.equal(smallLatency.effect!.low, null);
  assert.equal(smallLatency.effect!.high, null);
});
