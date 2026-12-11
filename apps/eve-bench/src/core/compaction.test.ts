import assert from "node:assert/strict";
import test from "node:test";

import { countMalformedEvents, renderCompactionTable, summarizeCompaction } from "./compaction.ts";
import type { ComparisonColumn } from "./dimension-tables.ts";
import type { CompactionMetrics, JobResult, TrialResult } from "./result.ts";

function trial(
  attempt: number,
  compaction?: CompactionMetrics,
  status: TrialResult["agent"]["status"] = "completed",
): TrialResult {
  const entry: TrialResult = {
    task: "t",
    attempt,
    harness: "h",
    model: "m",
    reward: 1,
    agent: { status, exitCode: status === "completed" ? 0 : 1, durationMs: 1 },
    verifier: { status: "completed", exitCode: 0, durationMs: 1 },
    usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  };
  return compaction ? { ...entry, compaction } : entry;
}

function column(label: string, trials: readonly TrialResult[]): ComparisonColumn {
  const result: JobResult = {
    job: label,
    dataset: { name: "d", version: "1", commit: "c" },
    harness: label,
    model: "m",
    trials,
    summary: { tasks: 1, attempts: trials.length, resolved: trials.length, meanReward: 1 },
  };
  return { label, result };
}

const metrics = (overrides: Partial<CompactionMetrics> = {}): CompactionMetrics => ({
  count: 0,
  failed: 0,
  triggerTokens: [],
  latencyMs: [],
  postCompaction: { steps: 0, inputTokens: 0, cachedTokens: 0 },
  overflowErrors: 0,
  ...overrides,
});

test("compaction summarizes means, medians over every compaction, and the cache ratio", () => {
  const summary = summarizeCompaction([
    trial(
      1,
      metrics({
        count: 2,
        triggerTokens: [100_000, 120_000],
        latencyMs: [4000, 6000],
        postCompaction: { steps: 10, inputTokens: 1000, cachedTokens: 750 },
        overflowErrors: 1,
      }),
    ),
    trial(
      2,
      metrics({
        count: 1,
        failed: 1,
        triggerTokens: [200_000],
        latencyMs: [10_000],
        postCompaction: { steps: 5, inputTokens: 1000, cachedTokens: 250 },
      }),
    ),
    trial(3),
    trial(4, metrics({ count: 9, failed: 2, overflowErrors: 3 }), "failed"),
  ]);
  assert.deepEqual(summary, {
    trials: 3,
    reported: 2,
    compactionsPerTrial: 1.5,
    triggerTokensMedian: 120_000,
    latencyMsMedian: 6000,
    cacheReuse: 0.5,
    overflowErrors: 4,
    failed: 3,
  });
});

test("compaction withholds a value that has no observations instead of reporting zero", () => {
  const none = summarizeCompaction([trial(1), trial(2)]);
  assert.equal(none.reported, 0);
  assert.equal(none.compactionsPerTrial, null);
  assert.equal(none.overflowErrors, null);
  const quiet = summarizeCompaction([trial(1, metrics())]);
  assert.equal(quiet.compactionsPerTrial, 0);
  assert.equal(quiet.triggerTokensMedian, null);
  assert.equal(quiet.latencyMsMedian, null);
  assert.equal(quiet.cacheReuse, null);
  assert.equal(quiet.overflowErrors, 0);
  assert.equal(summarizeCompaction([]).trials, 0);
});

test("the compaction table has a row per column with — for harnesses that report nothing", () => {
  const table = renderCompactionTable([
    column("eve@4fcc198", [
      trial(
        1,
        metrics({
          count: 2,
          triggerTokens: [100_000, 120_000],
          latencyMs: [4000, 6500],
          postCompaction: { steps: 10, inputTokens: 1000, cachedTokens: 750 },
          overflowErrors: 1,
          failed: 1,
        }),
      ),
    ]),
    column("opencode@cfc05b6", [trial(1)]),
  ]);
  assert.equal(
    table,
    [
      "| Harness | Compactions per trial | Trigger input | Latency | Cache reuse after compaction | Overflow errors | Failed compactions |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      "| `eve@4fcc198` | 2 | 110K | 5.3s | 75.0% | 1 | 1 |",
      "| `opencode@cfc05b6` | — | — | — | — | — | — |",
      "",
      "_Over attempts that completed or timed out and report compaction, from each harness's root session; trigger input and latency are medians over every completed compaction, overflow errors and failed compactions are totals over every measured attempt, crashed ones included. — when no value was reported._",
      "",
      "_Cache reuse is cache-read tokens over prompt tokens across the 5 model steps after each compaction._",
    ].join("\n"),
  );
  assert.equal(renderCompactionTable([column("pi", [trial(1)])]), undefined);
});

test("the compaction table still reports failures when every measured attempt failed", () => {
  const table = renderCompactionTable([
    column("eve@4fcc198", [trial(1, metrics({ failed: 1, overflowErrors: 2 }), "failed")]),
  ]);
  assert.match(String(table), /\| `eve@4fcc198` \| — \| — \| — \| — \| 2 \| 1 \|/u);
});

test("the compaction table is one sentence when attempts report compaction but none compacted", () => {
  const sentence = renderCompactionTable([
    column("eve", [trial(1, metrics()), trial(2, metrics())]),
    column("pi", [trial(1)]),
  ]);
  assert.match(String(sentence), /^Compaction did not run in any compared attempt/u);
  assert.doesNotMatch(String(sentence), /\|/u);
});

test("the compaction table keeps its rows when any harness failed, overflowed or compacted", () => {
  for (const overrides of [{ failed: 1 }, { overflowErrors: 1 }, { count: 1 }]) {
    const table = renderCompactionTable([column("eve", [trial(1, metrics(overrides))])]);
    assert.match(String(table), /\| Harness \|/u);
  }
});

test("the compaction table keeps its rows when only a crashed attempt compacted", () => {
  const table = renderCompactionTable([
    column("eve", [trial(1, metrics({ count: 1 }), "failed"), trial(2, metrics())]),
  ]);
  assert.match(String(table), /\| Harness \|/u);
});

test("the compaction table says when skipped malformed events may have undercounted", () => {
  const table = String(
    renderCompactionTable([column("eve", [trial(1, metrics({ malformedEvents: 2 }))])]),
  );
  assert.match(table, /\| Harness \|/u);
  assert.match(table, /2 events were skipped as malformed/u);
  assert.equal(countMalformedEvents([trial(1, metrics({ malformedEvents: 3 }))]), 3);
  assert.equal(countMalformedEvents([trial(1, metrics()), trial(2)]), 0);
});
