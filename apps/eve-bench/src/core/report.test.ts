import assert from "node:assert/strict";
import { test } from "node:test";

import {
  aggregateTasks,
  diffJobs,
  formatDiff,
  formatReport,
  renderTaskTable,
  renderPerformanceDetails,
} from "./report.ts";
import { summarize, type JobResult, type TrialResult } from "./result.ts";

function trial(
  task: string,
  attempt: number,
  reward: number | null,
  extra: Partial<TrialResult> = {},
): TrialResult {
  return {
    task,
    attempt,
    harness: "eve@local",
    model: "test/model",
    reward,
    agent: { status: "completed", exitCode: 0, durationMs: 1000 },
    verifier: { status: "completed", exitCode: 0, durationMs: 500 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.500Z",
    ...extra,
  };
}

function job(name: string, trials: TrialResult[]): JobResult {
  return {
    job: name,
    dataset: { name: "terminal-bench", version: "2.0", commit: "abc" },
    harness: "eve@local",
    model: "test/model",
    trials,
    summary: summarize(trials),
  };
}

test("summarize averages measured attempts and reports gaps separately, never as zeros", () => {
  const summary = summarize([trial("a", 1, 1), trial("a", 2, 0), trial("b", 1, null)]);
  assert.deepEqual(summary, { tasks: 2, attempts: 3, resolved: 1, gaps: 1, meanReward: 0.5 });
  const failed = { status: "failed", exitCode: 1, durationMs: 1 } as const;
  const ran = { inputTokens: 10, outputTokens: 1, cachedTokens: 0 };
  // A crash after a model call is a measured 0; one before any model call is a gap, whatever its reward.
  assert.deepEqual(
    summarize([
      trial("a", 1, 1),
      trial("a", 2, 0, { agent: failed, usage: ran }),
      trial("b", 1, 1, { agent: failed }),
    ]),
    { tasks: 2, attempts: 3, resolved: 1, gaps: 1, meanReward: 0.5 },
  );
  assert.deepEqual(summarize([trial("a", 1, null)]), {
    tasks: 1,
    attempts: 1,
    resolved: 0,
    gaps: 1,
    meanReward: null,
  });
  assert.deepEqual(summarize([]), {
    tasks: 0,
    attempts: 0,
    resolved: 0,
    gaps: 0,
    meanReward: null,
  });
});

test("junit report marks unresolved trials as failures", () => {
  const output = formatReport(
    job("j", [trial("a", 1, 1), trial("b", 1, 0, { error: "boom <x>" })]),
    "junit",
  );
  assert.match(output, /tests="2" failures="1"/u);
  assert.match(output, /<testcase name="a #1" time="1.500"\/>/u);
  assert.match(output, /<failure message="boom &lt;x>"\/>/u);
  // A gap is still a JUnit failure, but its message says it was not scored.
  const gap = formatReport(job("j", [trial("a", 1, null, { error: "setup failed" })]), "junit");
  assert.match(gap, /<failure message="unmeasured \(not scored\): setup failed"\/>/u);
});

test("diff reports per-task mean reward deltas", () => {
  const base = job("base", [trial("a", 1, 0), trial("a", 2, 1), trial("b", 1, 1)]);
  const candidate = job("cand", [trial("a", 1, 1), trial("a", 2, 1), trial("c", 1, 0)]);
  const deltas = diffJobs(base, candidate);
  assert.deepEqual(deltas, [
    { task: "a", base: 0.5, candidate: 1, delta: 0.5 },
    { task: "b", base: 1, candidate: null, delta: null },
    { task: "c", base: null, candidate: 0, delta: null },
  ]);
  assert.match(formatDiff(deltas), /1 task\(s\) changed, net \+0.500/u);
});

function metrics(sessions: readonly (readonly number[])[], inputTokens = 0): Partial<TrialResult> {
  return {
    sessionMetrics: sessions.map((toolCallsPerTurn) => ({ toolCallsPerTurn })),
    usage: { inputTokens, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  };
}

test("task metrics pool uneven attempts, sessions, and turns before taking medians", () => {
  const result = job("j", [
    trial("z", 1, 0, metrics([[0]])),
    trial("a", 2, 0, {
      ...metrics([[3, 3, 3]], 20),
      agent: { status: "timeout", exitCode: null, durationMs: 3000 },
    }),
    trial("a", 1, 1, metrics([[0], [2, 10]], 10)),
  ]);
  assert.deepEqual(aggregateTasks(result), [
    {
      task: "a",
      attempts: 2,
      resolved: 1,
      incomplete: 0,
      score: 0.5,
      latencyMs: 2000,
      sessionsPerAttempt: 1.5,
      turns: 2,
      turnsPerAttempt: 3,
      toolCallsPerSession: 9,
      toolCallsPerTurn: 3,
      toolCallsPerAttempt: 10.5,
      inputTokens: 30,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    },
    {
      task: "z",
      attempts: 1,
      resolved: 0,
      incomplete: 0,
      score: 0,
      latencyMs: 1000,
      sessionsPerAttempt: 1,
      turns: 1,
      turnsPerAttempt: 1,
      toolCallsPerSession: 0,
      toolCallsPerTurn: 0,
      toolCallsPerAttempt: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    },
  ]);
  const even = aggregateTasks(job("even", [trial("a", 1, 1, metrics([[0], [2, 8]]))]))[0]!;
  assert.equal(even.turns, 1.5);
  assert.equal(even.toolCallsPerSession, 5);
  assert.equal(even.toolCallsPerTurn, 2);
  const table = renderTaskTable(
    job("even", [trial("a", 1, 1, metrics([[0], [2, 8]]))]),
    "markdown",
  );
  assert.match(
    table,
    /Sessions\/attempt \(median\).*Turns\/attempt \(median\).*Tool calls\/attempt \(median\)/u,
  );
  assert.match(table, /\| a \| 1 \| 1 \| 0 \| 1\.000 \| 1000 \| 2 \| 3 \| 10 \| 0 \|/u);
});

test("latency excludes skipped, missing, and invalid durations, preserving genuine zero", () => {
  const durations = [0, 2000, -1, NaN, Infinity, undefined];
  const trials = durations.map((durationMs, index) =>
    trial("a", index + 1, 1, {
      agent: { status: "completed", exitCode: 0, durationMs: durationMs as number },
    }),
  );
  trials.push(
    trial("a", 7, null, { agent: { status: "skipped", exitCode: null, durationMs: 90000 } }),
  );
  assert.equal(aggregateTasks(job("j", trials))[0]!.latencyMs, 1000);
  assert.equal(aggregateTasks(job("j", trials.slice(2)))[0]!.latencyMs, null);
  const missingAgent = trial("a", 1, 1);
  Reflect.set(missingAgent, "agent", undefined);
  assert.equal(aggregateTasks(job("j", [missingAgent]))[0]!.latencyMs, null);
});

test("task latency uses only efficiency samples: crashes and gaps are fast and do not count", () => {
  const failed = { status: "failed", exitCode: 1, durationMs: 10 } as const;
  const ran = { inputTokens: 10, outputTokens: 1, cachedTokens: 0 };
  const trials = [
    trial("a", 1, 1, { agent: { status: "completed", exitCode: 0, durationMs: 3000 } }),
    trial("a", 2, 0, { agent: { status: "timeout", exitCode: null, durationMs: 5000 } }),
    trial("a", 3, 0, { agent: failed, usage: ran }), // measured crash
    trial("a", 4, null, { agent: failed }), // gap
  ];
  assert.equal(aggregateTasks(job("j", trials))[0]!.latencyMs, 4000);
});

test("old and partially covered results never claim session or token metrics", () => {
  const old = trial("a", 1, 1, { usage: metrics([], 12).usage });
  const row = aggregateTasks(job("old", [old]))[0]!;
  assert.equal(row.latencyMs, 1000);
  assert.equal(row.inputTokens, 12);
  assert.equal(row.turns, null);
  assert.equal(row.toolCallsPerSession, null);
  assert.equal(row.toolCallsPerTurn, null);
  const partial = aggregateTasks(
    job("partial", [trial("a", 1, 1, metrics([[0]], 15)), trial("a", 2, 1)]),
  )[0]!;
  assert.equal(partial.turns, null);
  assert.equal(partial.toolCallsPerSession, null);
  assert.equal(partial.toolCallsPerTurn, null);
  assert.equal(partial.inputTokens, null);
});

test("invalid session metrics invalidate all session cells, independently of token usage", () => {
  const invalid = [
    undefined,
    null,
    {},
    [],
    [null],
    [{}],
    [{ toolCallsPerTurn: "0" }],
    ...[-1, 0.5, NaN, Infinity, "1", null, undefined, Number.MAX_SAFE_INTEGER + 1].map((value) => [
      { toolCallsPerTurn: [0, value] },
    ]),
  ];
  for (const sessionMetrics of invalid) {
    const result = job("j", [
      trial("a", 1, 1, metrics([[1]], 5)),
      trial("a", 2, 1, {
        ...metrics([[0]], 7),
        sessionMetrics: sessionMetrics as TrialResult["sessionMetrics"],
      }),
    ]);
    const row = aggregateTasks(result)[0]!;
    assert.deepEqual(
      [row.turns, row.toolCallsPerSession, row.toolCallsPerTurn, row.inputTokens],
      [null, null, null, 12],
    );
  }
});

test("input tokens require valid full coverage and safe totals without hiding zero", () => {
  for (const value of [undefined, null, -1, NaN, Infinity, 0.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
    const row = aggregateTasks(
      job("j", [
        trial("a", 1, 1, metrics([[0]], 10)),
        trial("a", 2, 1, {
          ...metrics([[0]]),
          usage: { inputTokens: value as number, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
        }),
      ]),
    )[0]!;
    assert.equal(row.inputTokens, null);
    assert.equal(row.toolCallsPerTurn, 0);
  }
  const overflow = aggregateTasks(
    job("j", [
      trial("a", 1, 1, metrics([[0]], Number.MAX_SAFE_INTEGER)),
      trial("a", 2, 1, metrics([[0]], 1)),
    ]),
  )[0]!;
  assert.equal(overflow.inputTokens, null);
  assert.equal(aggregateTasks(job("j", [trial("a", 1, 1, metrics([[0]], 0))]))[0]!.inputTokens, 0);
});

test("captured empty sessions are zero-turn sessions, not fabricated per-turn samples", () => {
  const row = aggregateTasks(job("j", [trial("a", 1, 1, metrics([[]]))]))[0]!;
  assert.deepEqual([row.turns, row.toolCallsPerSession, row.toolCallsPerTurn], [0, 0, null]);
});

test("empty jobs and incomplete scores never use missing rewards as zero", () => {
  assert.deepEqual(aggregateTasks(job("empty", [])), []);
  assert.match(formatReport(job("empty", []), "console"), /mean reward n\/a \(incomplete\)/u);
  for (const reward of [null, undefined, NaN, Infinity]) {
    const incomplete = job("j", [trial("a", 1, 1), trial("a", 2, reward as number | null)]);
    assert.equal(aggregateTasks(incomplete)[0]!.score, null);
    assert.equal(aggregateTasks(incomplete)[0]!.resolved, 1);
    assert.match(
      renderTaskTable(incomplete, "markdown"),
      /\| a \| 2 \| 1 \| 1 \| n\/a \(incomplete\) \|/u,
    );
    assert.equal(diffJobs(job("base", [trial("a", 1, 0)]), incomplete)[0]!.delta, null);
  }
});

test("known missing and duplicate attempts suppress complete-coverage metrics", () => {
  const result: JobResult = {
    ...job("j", [trial("a", 1, 1, metrics([[0]], 5))]),
    provenance: {
      execution: { attempts: 2, concurrency: 1, nativeBuild: false },
      harness: {},
      verifiers: { a: "hash", b: "hash" },
    },
  };
  const rows = aggregateTasks(result);
  assert.equal(rows[0]!.incomplete, 1);
  assert.equal(rows[1]!.incomplete, 2);
  for (const row of rows)
    assert.deepEqual(
      [row.score, row.turns, row.toolCallsPerSession, row.toolCallsPerTurn, row.inputTokens],
      [null, null, null, null, null],
    );
  const duplicate = aggregateTasks(
    job("j", [trial("a", 1, 1, metrics([[0]])), trial("a", 1, 1, metrics([[0]]))]),
  )[0]!;
  assert.equal(duplicate.inputTokens, null);
  assert.equal(duplicate.turns, null);
  assert.equal(duplicate.score, null);
});

test("console and Markdown share columns, ordering, and values with safe task text", () => {
  const result = job("j\u001b[31m", [
    trial("z", 1, 0, metrics([[0]], 0)),
    trial("a|<b>*[x]`\n\r\u001b[31m", 1, 1),
  ]);
  const markdown = renderTaskTable(result, "markdown");
  const consoleTable = renderTaskTable(result, "console");
  const consoleReport = formatReport(result, "console");
  assert.ok(consoleReport.includes(consoleTable));
  for (const column of markdown
    .split("\n")[0]!
    .split("|")
    .map((cell) => cell.trim())
    .filter(Boolean)) {
    assert.ok(consoleTable.includes(column), column);
  }
  assert.ok(markdown.includes("a\\|&lt;b&gt;\\*\\[x\\]\\`"));
  assert.ok(consoleReport.includes("\\u001b"));
  // oxlint-disable-next-line no-control-regex
  assert.doesNotMatch(markdown + consoleReport, /[\r\u001b]/u);
  assert.equal(markdown.split("\n").length, 4);
  assert.ok(markdown.indexOf("| a") < markdown.indexOf("| z"));
  assert.match(markdown, /\| z \| 1 \| 0 \| 0 \| 0\.000 \| 1000 \| 1 \| 1 \| 0 \| 0 \|/u);
});

test("JSON serialization remains unchanged with metric fields", () => {
  const result = job("j", [trial("a", 1, 1, metrics([[0, 2]], 9))]);
  assert.equal(formatReport(result, "json"), `${JSON.stringify(result, null, 2)}\n`);
  assert.match(formatReport(result, "junit"), /<testcase name="a #1" time="1\.500"\/>/u);
});

test("shared performance details preserve overlapping elapsed time and incomplete usage", () => {
  const result = job("metrics", [trial("one", 1, 0), trial("two", 1, 1)]);
  for (const entry of result.trials)
    Object.assign(entry, {
      usage: { inputTokens: 1000, cachedTokens: 800, outputTokens: 10, costUsd: 0.02 },
    });
  const report = renderPerformanceDetails(result);
  assert.match(report, /Total \| — \| — \| — \| 2,000 \| 1,600 \| 20 \| \$0\.0400/);
  assert.match(report, /Trial span: 1\.50 s/);
  const incomplete = {
    ...result,
    trials: [{ ...result.trials[0]!, usage: undefined }, result.trials[1]!],
  };
  assert.match(
    renderPerformanceDetails(incomplete),
    /Total \| — \| — \| — \| 1,000 \(1\/2 trials\) \| 800 \(1\/2 trials\) \| 10 \(1\/2 trials\) \| — \|/,
  );
  const none = {
    ...result,
    trials: result.trials.map((entry) => ({ ...entry, usage: undefined })),
  };
  assert.match(
    renderPerformanceDetails(none),
    /Total \| — \| — \| — \| unavailable \| unavailable \| unavailable \| — \|/,
  );
});

test("performance details show unreported cost as unavailable and never total a partial cost", () => {
  const result = job("cost", [trial("one", 1, 0), trial("two", 1, 1)]);
  Object.assign(result.trials[0]!, {
    usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 10, costUsd: 0.02 },
  });
  Object.assign(result.trials[1]!, {
    usage: { inputTokens: 500, cachedTokens: 0, outputTokens: 5 },
  });
  const report = renderPerformanceDetails(result);
  assert.match(report, /\| one \/ 1 \|.* \| \$0\.0200 \|/);
  assert.match(report, /\| two \/ 1 \|.* \| 5 \| — \|/);
  assert.match(report, /Total \| — \| — \| — \| 1,500 \| 0 \| 15 \| — \|/);
  assert.doesNotMatch(report, /\$0\.0000/);
  assert.equal(aggregateTasks(result).find((task) => task.task === "two")!.costUsd, null);
  assert.equal(aggregateTasks(result).find((task) => task.task === "one")!.costUsd, 0.02);
});
