import assert from "node:assert/strict";
import test from "node:test";

import {
  compactCount,
  compactDuration,
  formatDurationDelta,
  formatPercentDelta,
  formatTokenDelta,
  pairedInterval,
  pairedResolveInterval,
  passAtK,
  passHatK,
  rankDimensions,
  rankPositions,
  renderBaselineTable,
  renderDimensionSections,
  renderDimensionTables,
  renderRankingTable,
  taskLosses,
  type ComparisonColumn,
} from "./dimension-tables.ts";
import type { JobResult, TrialResult } from "./result.ts";

interface TrialSpec {
  readonly task: string;
  readonly attempt?: number;
  readonly reward: number | null;
  readonly ms?: number;
  readonly tokens?: readonly [number, number];
  readonly status?: "completed" | "failed" | "timeout";
}

/** `harness` defaults to the label; a stored baseline shares its live column's harness. */
function column(
  label: string,
  trials: readonly TrialSpec[],
  role?: ComparisonColumn["role"],
  harness = label,
): ComparisonColumn {
  const result: JobResult = {
    job: label,
    dataset: { name: "d", version: "1", commit: "c" },
    harness,
    model: "m",
    trials: trials.map((spec) => {
      const entry: {
        task: string;
        attempt: number;
        harness: string;
        model: string;
        reward: number | null;
        agent: TrialResult["agent"];
        verifier: TrialResult["verifier"];
        usage?: TrialResult["usage"];
        startedAt: string;
        finishedAt: string;
      } = {
        task: spec.task,
        attempt: spec.attempt ?? 1,
        harness: label,
        model: "m",
        reward: spec.reward,
        agent: {
          status: spec.status ?? "completed",
          exitCode: spec.status === "failed" ? 1 : 0,
          durationMs: spec.ms ?? Number.NaN,
        },
        verifier: { status: "completed", exitCode: 0, durationMs: 1 },
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      };
      if (spec.tokens)
        entry.usage = {
          inputTokens: spec.tokens[0],
          outputTokens: spec.tokens[1],
          cachedTokens: 0,
          costUsd: 0,
        };
      return entry;
    }),
    summary: { tasks: trials.length, attempts: trials.length, resolved: 0, meanReward: 0 },
  };
  return role ? { label, result, role } : { label, result };
}

const rows = (columns: readonly ComparisonColumn[]) =>
  Object.fromEntries(
    rankDimensions(columns).map((ranking) => [
      ranking.dimension,
      ranking.rows.map((row) => [row.column.label, row.position, row.score, row.delta]),
    ]),
  );

test("compact formatting matches the live view", () => {
  assert.equal(compactCount(185_000), "185K");
  assert.equal(compactCount(1_234_567), "1.2M");
  assert.equal(compactCount(42), "42");
  assert.equal(compactDuration(54_000), "54s");
  assert.equal(compactDuration(308_000), "5m08s");
});

test("Δ formatting: signed so negative is behind the winner, ±0 for no difference", () => {
  assert.equal(formatPercentDelta(15), "+15%");
  assert.equal(formatPercentDelta(-10), "-10%");
  assert.equal(formatPercentDelta(0), "±0");
  assert.equal(formatDurationDelta(15_000), "+15s");
  assert.equal(formatDurationDelta(-62_000), "-1m02s");
  assert.equal(formatDurationDelta(400), "±0");
  assert.deepEqual(
    [formatDurationDelta(128_500), formatDurationDelta(-128_500)],
    ["+2m09s", "-2m09s"],
    "a half-second rounds the same way on both sides",
  );
  assert.equal(formatTokenDelta(1_300_000, 111_000), "+1.3M↑ +111K↓");
  assert.equal(formatTokenDelta(-5_300_000, -62_000), "-5.3M↑ -62K↓");
  assert.equal(formatTokenDelta(0, 500), "±0↑ +500↓");
  assert.equal(formatTokenDelta(0, 0), "±0");
});

test("positions are dense ranks: ties share a position and the next distinct value follows", () => {
  const entries = [{ v: 3 }, { v: 1 }, { v: 3 }, { v: 2 }];
  assert.deepEqual([...rankPositions(entries, (entry) => entry.v, true).values()], [1, 3, 1, 2]);
  assert.deepEqual([...rankPositions(entries, (entry) => entry.v, false).values()], [3, 1, 3, 2]);
});

test("rankings: the winner first, then the rest by position; Δ is each row's distance from the winner", () => {
  const columns = [
    column(
      "eve@a70f2a1",
      [
        { task: "a", reward: 1, ms: 60_000, tokens: [100_000, 5_000] },
        { task: "b", reward: 0, ms: 60_000, tokens: [100_000, 5_000] },
      ],
      "current",
      "eve",
    ),
    column("pi", [
      { task: "a", reward: 1, ms: 40_000, tokens: [50_000, 2_000] },
      { task: "b", reward: 1, ms: 40_000, tokens: [50_000, 2_000] },
    ]),
    column("opencode", [
      { task: "a", reward: 1, ms: 50_000, tokens: [70_000, 3_000] },
      { task: "b", reward: 0, ms: 50_000, tokens: [70_000, 3_000] },
    ]),
    column(
      "eve@b",
      [
        { task: "a", reward: 1, ms: 70_000, tokens: [120_000, 6_000] },
        { task: "b", reward: 1, ms: 70_000, tokens: [120_000, 6_000] },
      ],
      "baseline",
      "eve",
    ),
  ];
  const ranked = rows(columns);
  // The stored baseline resolved both tasks but takes no position: only this run's columns rank.
  assert.deepEqual(ranked.resolved, [
    ["pi", 1, "2/2 (100%)", "±0"],
    ["eve@a70f2a1", 2, "1/2 (50%)", "-50%"],
    ["opencode", 2, "1/2 (50%)", "-50%"],
  ]);
  assert.deepEqual(ranked.latency, [
    ["pi", 1, "40s", "±0"],
    ["opencode", 2, "50s", "+10s"],
    ["eve@a70f2a1", 3, "1m00s", "+20s"],
  ]);
  assert.deepEqual(ranked.tokens, [
    ["pi", 1, "100K↑ 4K↓", "±0"],
    ["opencode", 2, "140K↑ 6K↓", "+40K↑ +2K↓"],
    ["eve@a70f2a1", 3, "200K↑ 10K↓", "+100K↑ +6K↓"],
  ]);
  const [correctness, latency] = rankDimensions(columns);
  const table = renderRankingTable(correctness!);
  assert.equal(table.split("\n")[2], "| `pi` (Winner) | 1st | 2/2 (100%) | ±0 | — |");
  assert.equal(table.split("\n")[3], "| `eve@a70f2a1` (Current) | 2nd | 1/2 (50%) | -50% | — |");
  assert.doesNotMatch(table, /eve@b|Baseline/u);
  // The baseline is compared with its own live column alone, Δ being this run minus the baseline.
  assert.deepEqual(
    latency!.baselines.map((row) => [
      row.column.label,
      row.baseline.label,
      row.score,
      row.baselineScore,
      row.delta,
      row.interval,
      row.tie,
    ]),
    [["eve@a70f2a1", "eve@b", "1m00s", "1m10s", "-10s", undefined, false]],
  );
  assert.equal(
    renderBaselineTable(correctness!),
    [
      "| Harness | Score | Own baseline | Baseline score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      "| `eve@a70f2a1` | 1/2 (50%) | `eve@b` | 2/2 (100%) | -50% | — |",
      "",
      "_Own baseline: the same harness's stored result from earlier run(s), paired by task and never ranked_",
    ].join("\n"),
  );
  assert.equal(
    renderBaselineTable(rankDimensions(columns.slice(0, 3))[0]!),
    null,
    "no table without a baseline",
  );
});

test("a competitor's stored baseline never becomes the winner, even when it beats every live result", () => {
  // vercel/eve run 41719837910: opencode's stored 32/36 led the table as Winner and eve's Δ
  // was measured against it, while opencode scored 26/36 and pi 29/36 in the same run.
  const tasks = ["t0", "t1", "t2", "t3", "t4", "t5"];
  const scored = (
    label: string,
    rewards: readonly number[],
    role: ComparisonColumn["role"],
    harness: string,
  ) =>
    column(
      label,
      tasks.map((task, index) => ({ task, reward: rewards[index]!, ms: 60_000 })),
      role,
      harness,
    );
  const columns = [
    scored("eve@9450cf2", [1, 1, 1, 1, 0, 0], "current", "eve"),
    scored("opencode", [1, 1, 1, 1, 1, 0], "live", "opencode"),
    scored("eve@55dc41f", [1, 1, 1, 0, 0, 0], "baseline", "eve"),
    scored("opencode@55dc41f", [1, 1, 1, 1, 1, 1], "baseline", "opencode"),
  ];
  const [correctness] = rankDimensions(columns);
  // One-task difference across 6 tasks is within the 95% paired CI, so both live harnesses share tier 1.
  assert.deepEqual(
    correctness!.rows.map((row) => [
      row.column.label,
      row.position,
      row.score,
      row.winner,
      row.delta,
      row.tie,
    ]),
    [
      ["opencode", 1, "5/6 (83%)", true, "±0", false],
      ["eve@9450cf2", 1, "4/6 (67%)", false, "-16%", true],
    ],
  );
  assert.deepEqual(
    correctness!.baselines.map((row) => [
      row.column.label,
      row.baseline.label,
      row.score,
      row.baselineScore,
      row.delta,
    ]),
    [
      ["eve@9450cf2", "eve@55dc41f", "4/6 (67%)", "3/6 (50%)", "+17%"],
      ["opencode", "opencode@55dc41f", "5/6 (83%)", "6/6 (100%)", "-17%"],
    ],
  );
  assert.doesNotMatch(renderRankingTable(correctness!), /@55dc41f|\(Winner\)/u);
});

test("the winner leads with ±0, ties for first go to current, and a lone column is its own winner", () => {
  const current = column("eve@a", [{ task: "t", reward: 1, ms: 60_000 }], "current");
  const faster = column("pi", [{ task: "t", reward: 1, ms: 30_000 }]);
  assert.deepEqual(rows([current, faster]).latency, [
    ["pi", 1, "30s", "±0"],
    ["eve@a", 2, "1m00s", "+30s"],
  ]);
  const resolved = rankDimensions([faster, current])[0]!;
  assert.deepEqual(
    resolved.rows.map((row) => [row.column.label, row.position, row.delta, row.winner]),
    [
      ["eve@a", 1, "±0", true],
      ["pi", 1, "±0", false],
    ],
  );
  assert.deepEqual(rows([current]).latency, [["eve@a", 1, "1m00s", "±0"]]);
  assert.deepEqual(rows([faster]).latency, [["pi", 1, "30s", "±0"]]);
});

test("tables list one row per task plus a total/median row with the best cells bold; sections wrap them in details", () => {
  const columns = [
    column("a", [
      { task: "t1", reward: 1, ms: 60_000, tokens: [200_000, 8_000] },
      { task: "t2", reward: 0, ms: 30_000 },
    ]),
    column("b (store)", [{ task: "t1", reward: 0, ms: 45_000, tokens: [120_000, 4_000] }], "store"),
  ];
  const tables = renderDimensionTables(columns);
  // The store reference is not ranked, so the total counts the attempts the ranked column measured.
  assert.equal(
    tables.resolved,
    [
      "| Task | a | b (store) |",
      "| --- | ---: | ---: |",
      "| t1 | **1/1** | 0/1 |",
      "| t2 | **0/1** | — |",
      "| Total | **1/2** | 0/1 |",
    ].join("\n"),
  );
  assert.equal(
    tables.latency,
    [
      "| Task | a | b (store) |",
      "| --- | ---: | ---: |",
      "| t1 | 1m00s | **45s** |",
      "| t2 | **30s** | — |",
      "| Median | **45s** | **45s** |",
    ].join("\n"),
  );
  assert.equal(
    tables.tokens,
    [
      "| Task | a | b (store) |",
      "| --- | ---: | ---: |",
      "| t1 | 200K↑ 8K↓ | **120K↑ 4K↓** |",
      "| t2 | — | — |",
      "| Total | 200K↑ 8K↓ (1/2 trials) | **120K↑ 4K↓** |",
    ].join("\n"),
  );
  const sections = renderDimensionSections(columns);
  assert.match(
    sections,
    /^## Correctness\n\n\| Harness \| Position \| Score \| Δ \| 95% CI \|\n\| --- \| ---: \| ---: \| ---: \| ---: \|\n\| `a` \(Winner\) \| 1st \| 1\/2 \(50%\) \| ±0 \| — \|\n\n_`b \(store\)` is from an earlier run and not ranked_\n\n<details><summary>All harnesses and tasks<\/summary>\n\n\| Task \| a \| b \(store\) \|/u,
  );
  assert.match(sections, /<\/details>\n\n## Latency\n\n/u);
  assert.match(sections, /## Token usage\n\n/u);
});

test("one refused trial leaves a gap in its row and shrinks the common task set, which the note names", () => {
  const columns = [
    column(
      "eve",
      [
        { task: "a", reward: 1, ms: 60_000, tokens: [1000, 10] },
        { task: "b", reward: 1, ms: 90_000, tokens: [2000, 20] },
      ],
      "current",
    ),
    column("pi", [
      { task: "a", reward: 1, ms: 30_000, tokens: [500, 5] },
      { task: "b", reward: 1, ms: 40_000, tokens: [700, 7] },
    ]),
  ];
  // Gemini's content filter: the agent fails fast with usage but no score.
  const refused = columns[0]!.result.trials[1]!;
  Object.assign(refused, {
    reward: null,
    agent: { ...refused.agent, status: "failed", durationMs: 13_000 },
  });
  const [resolved, latency, tokens] = rankDimensions(columns);
  // pi's b attempt leaves correctness too: both columns are compared on task a alone.
  assert.deepEqual(
    resolved!.rows.map((row) => [row.column.label, row.score]),
    [
      ["eve", "1/1 (100%)"],
      ["pi", "1/1 (100%)"],
    ],
  );
  assert.deepEqual(resolved!.notes, ["over 1/2 task attempts all harnesses measured"]);
  // The 13s refusal never counts as fast: latency and tokens compare only task a.
  assert.deepEqual(
    latency!.rows.map((row) => [row.column.label, row.score, row.delta]),
    [
      ["pi", "30s", "±0"],
      ["eve", "1m00s", "+30s"],
    ],
  );
  assert.deepEqual(latency!.notes, ["over 1/2 tasks all harnesses completed"]);
  assert.deepEqual(tokens!.notes, ["over 1/2 tasks all harnesses completed"]);
  assert.match(renderRankingTable(latency!), /\n\n_over 1\/2 tasks all harnesses completed_$/u);
  const tables = renderDimensionTables(columns);
  assert.match(
    tables.latency,
    /\| b \| — \| \*\*40s\*\* \|/u,
    "refused cell is a gap, not 13s; the only value is best",
  );
  assert.match(tables.resolved, /\| b \| — \| \*\*1\/1\*\* \|/u, "refused cell is a gap, not 0/1");
});

test("agent failures after a model call count as losses in the correctness denominator", () => {
  // pi in vercel/eve run 35869524793: four trials ended on Gemini finish_reason "other" after
  // real work, and their verifiers wrote 0. The PR comment showed 2/3 (67%); the result is 2/7.
  const failedAfterWork = {
    reward: 0,
    ms: 140_000,
    tokens: [600_000, 14_000] as const,
    status: "failed" as const,
  };
  const pi = column("pi", [
    { task: "a", reward: 1, ms: 80_000, tokens: [35_000, 3_000] },
    { task: "b", reward: 1, ms: 400_000, tokens: [150_000, 8_000] },
    { task: "c", reward: 0, ms: 750_000, tokens: [5_500_000, 58_000] },
    { task: "d", ...failedAfterWork },
    { task: "e", ...failedAfterWork },
    { task: "f", ...failedAfterWork },
    { task: "g", ...failedAfterWork },
  ]);
  const [resolved] = rankDimensions([pi]);
  assert.deepEqual(
    resolved!.rows.map((row) => [row.column.label, row.score]),
    [["pi", "2/7 (29%)"]],
  );
  // A failure before any model call is still our setup's gap, not pi's loss.
  const unreached = column("pi", [
    { task: "a", reward: 1, ms: 80_000, tokens: [35_000, 3_000] },
    { task: "b", reward: 0, ms: 1_000, status: "failed" },
  ]);
  assert.deepEqual(
    rankDimensions([unreached])[0]!.rows.map((row) => row.score),
    ["1/1 (100%)"],
  );
});

test("a harness that reports no tokens is named and left out, instead of emptying the token ranking", () => {
  // vercel/eve run 35782557149: pi reported no usage anywhere, and cancel lacked usage for two harnesses.
  const withTokens = (
    label: string,
    perTask: Record<string, readonly [number, number] | undefined>,
    role?: ComparisonColumn["role"],
  ) =>
    column(
      label,
      Object.entries(perTask).map(([task, tokens]) => {
        const spec: {
          task: string;
          reward: number;
          ms: number;
          tokens?: readonly [number, number];
        } = { task, reward: 1, ms: 60_000 };
        if (tokens) spec.tokens = tokens;
        return spec;
      }),
      role,
    );
  const columns = [
    withTokens(
      "eve@3dd3653",
      { cancel: undefined, dossier: [491_000, 11_000], git: [2_800_000, 36_000] },
      "current",
    ),
    withTokens("opencode", {
      cancel: undefined,
      dossier: [104_000, 1_000],
      git: [1_100_000, 6_000],
    }),
    withTokens("pi", { cancel: undefined, dossier: undefined, git: undefined }),
  ];
  const tokens = rankDimensions(columns)[2]!;
  assert.deepEqual(
    tokens.rows.map((row) => [row.column.label, row.position, row.score, row.delta]),
    [
      ["opencode", 1, "1.2M↑ 7K↓", "±0"],
      ["eve@3dd3653", 2, "3.3M↑ 47K↓", "+2.1M↑ +40K↓"],
    ],
  );
  assert.deepEqual(tokens.notes, [
    "over 2/3 tasks all harnesses completed",
    "`pi` reports no tokens",
  ]);
  assert.equal(tokens.commonTasks, 2);
  assert.match(
    renderRankingTable(tokens),
    /_over 2\/3 tasks all harnesses completed; `pi` reports no tokens_$/u,
  );
});

test("losses: outscored tasks, then tasks where another column is both faster and cheaper; gaps never count", () => {
  const current = column("eve@3dd3653", [
    { task: "outscored", reward: 0, ms: 60_000, tokens: [100, 1] },
    { task: "dominated", reward: 1, ms: 90_000, tokens: [9_000, 90] },
    { task: "mixed", reward: 1, ms: 90_000, tokens: [100, 1] },
    { task: "won", reward: 1, ms: 10_000, tokens: [100, 1] },
    { task: "refused-elsewhere", reward: 0, ms: 60_000, tokens: [100, 1] },
  ]);
  const opencode = column("opencode", [
    { task: "outscored", reward: 1, ms: 30_000, tokens: [100, 1] },
    { task: "dominated", reward: 1, ms: 30_000, tokens: [1_000, 10] },
    { task: "mixed", reward: 1, ms: 30_000, tokens: [5_000, 50] },
    { task: "won", reward: 1, ms: 20_000, tokens: [200, 2] },
    { task: "refused-elsewhere", reward: null },
  ]);
  const refused = opencode.result.trials.find((trial) => trial.task === "refused-elsewhere")!;
  Object.assign(refused, { agent: { ...refused.agent, status: "failed" } });
  assert.deepEqual(taskLosses(current, [opencode]), [
    { task: "dominated", reason: "slower and more tokens than opencode" },
    { task: "outscored", reason: "lost to opencode" },
  ]);
});

test("pass@k and pass^k: unbiased at-least-one and all-k estimators averaged per task", () => {
  assert.equal(
    passHatK(
      [
        { resolved: 5, attempts: 5 },
        { resolved: 0, attempts: 5 },
      ],
      5,
    ),
    0.5,
  );
  // 3 of 5 passing: C(3,2)/C(5,2) = 3/10 that two draws both pass; 1 - C(2,2)/C(5,2) = 9/10 that at least one passes.
  assert.equal(passHatK([{ resolved: 3, attempts: 5 }], 2), 0.3);
  assert.equal(passHatK([{ resolved: 1, attempts: 5 }], 2), 0);
  assert.equal(passAtK([{ resolved: 3, attempts: 5 }], 2), 0.9);
  assert.equal(
    passAtK(
      [
        { resolved: 1, attempts: 5 },
        { resolved: 0, attempts: 5 },
      ],
      5,
    ),
    0.5,
  );
});

test("paired intervals stay deterministic, need five shared tasks, and avoid small-sample false positives", () => {
  const mean = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const tasks = (values: readonly number[]) =>
    new Map(values.map((value, index) => [`t${index}`, value]));
  const behind = pairedInterval(tasks([0, 0, 0, 0, 0, 0]), tasks([1, 1, 1, 1, 1, 1]), mean);
  assert.deepEqual(behind, [-1, -1]);
  const mixed = pairedInterval(tasks([1, 0, 1, 0, 1, 0]), tasks([0, 1, 0, 1, 1, 0]), mean);
  assert.ok(mixed && mixed[0] < 0 && mixed[1] > 0);
  assert.deepEqual(
    pairedInterval(tasks([1, 0, 1, 0, 1, 0]), tasks([0, 1, 0, 1, 1, 0]), mean),
    mixed,
  );
  // Only tasks both columns measured are paired.
  assert.equal(pairedInterval(tasks([1, 1, 1, 1, 1, 1]), tasks([0, 0, 0, 0]), mean), null);

  // Regression for swe-lean run 46167531832 (unchanged opencode@2.4.2 vs own baseline):
  // 4 tasks tied at 5/5 and 3 active tasks leaning negative (exact sign-flip p = 0.25) used to
  // trigger a false-positive -34% to -3% CI under naive percentile bootstrap.
  const counts = (resolved: readonly number[]) =>
    new Map(resolved.map((c, index) => [`t${index}`, { resolved: c, attempts: 5 }]));
  const unchanged = pairedResolveInterval(
    counts([5, 5, 5, 5, 4, 3, 0]),
    counts([5, 5, 5, 5, 5, 5, 3]),
  );
  assert.ok(
    unchanged && unchanged[0] < 0 && unchanged[1] > 0,
    `expected CI crossing 0, got ${JSON.stringify(unchanged)}`,
  );
});

test("rankings group statistically tied harnesses into shared tiers and add pass@k and pass^k with repeated attempts", () => {
  const names = ["a", "b", "c", "d", "e", "f"];
  const trials = (
    pattern: (task: number, attempt: number) => number,
    ms: (task: number) => number,
  ) =>
    names.flatMap((task, index) =>
      [0, 1, 2].map((attempt) => ({ task, reward: pattern(index, attempt), ms: ms(index) })),
    );
  const winner = column(
    "eve@a",
    trials(
      () => 1,
      (task) => 10_000 + task * 1000,
    ),
    "current",
  );
  const close = column(
    "opencode",
    trials(
      (task, attempt) => (task === 0 && attempt === 0 ? 0 : 1),
      (task) => 10_000 + task * 1000 + (task % 2 ? 2000 : -2000),
    ),
  );
  const far = column(
    "pi",
    trials(
      () => 0,
      (task) => 60_000 + task * 1000,
    ),
  );
  const [correctness, latency] = rankDimensions([winner, close, far]);
  assert.equal(correctness!.passK, 3);
  assert.deepEqual(
    correctness!.rows.map((row) => [
      row.column.label,
      row.position,
      row.score,
      row.passAt,
      row.passHat,
      row.delta,
      row.tie,
    ]),
    [
      ["eve@a", 1, "18/18 (100%)", 1, 1, "±0", false],
      ["opencode", 1, "17/18 (94%)", 1, 5 / 6, "-6%", true],
      ["pi", 2, "0/18 (0%)", 0, 0, "-100%", false],
    ],
  );
  const table = renderRankingTable(correctness!);
  assert.equal(
    table.split("\n")[0],
    "| Harness | Position | Score | pass@3 | pass^3 | Δ | 95% CI |",
  );
  assert.doesNotMatch(
    table,
    /\(Current, Winner\)/u,
    "no Winner badge when tier 1 is statistically tied",
  );
  assert.match(
    table,
    /\| `opencode` \| 1st \| 17\/18 \(94%\) \| 100% \| 83% \| -6% \(tie\) \| -35% to \+24% \|/u,
  );
  assert.match(table, /\| `pi` \| 2nd \| 0\/18 \(0%\) \| 0% \| 0% \| -100% \| -100% to -72% \|/u);
  // Sole separated leader keeps (Winner).
  assert.match(
    renderRankingTable(rankDimensions([winner, far])[0]!),
    /\| `eve@a` \(Current, Winner\) \| 1st \|/u,
  );
  // Latency and tokens never carry pass@k or pass^k.
  assert.equal(latency!.passK, undefined);
  assert.doesNotMatch(renderRankingTable(latency!), /pass[@^]/u);
  assert.match(
    table,
    /_95% CI: paired t-interval over tasks with within-task binomial variance floor, among this run's harnesses only; tie: the interval includes ±0, so tied rows share a position_$/u,
  );
  assert.equal(latency!.rows.find((row) => row.column.label === "opencode")!.tie, true);
  assert.equal(latency!.rows.find((row) => row.column.label === "pi")!.tie, false);
});

test("a crash after a model call is a measured 0 for correctness but never an efficiency sample", () => {
  const crashed = {
    task: "a",
    reward: 0,
    ms: 5_000,
    tokens: [100, 1] as const,
    status: "failed" as const,
  };
  const columns = [
    column("eve", [crashed, { task: "b", reward: 1, ms: 60_000, tokens: [1000, 10] }], "current"),
    column("pi", [
      { task: "a", reward: 1, ms: 50_000, tokens: [900, 9] },
      { task: "b", reward: 1, ms: 30_000, tokens: [700, 7] },
    ]),
  ];
  const [resolved, latency, tokens] = rankDimensions(columns);
  assert.deepEqual(
    resolved!.rows.map((row) => [row.column.label, row.score]),
    [
      ["pi", "2/2 (100%)"],
      ["eve", "1/2 (50%)"],
    ],
  );
  // The 5s crash would otherwise win task a on latency and tokens.
  assert.deepEqual(
    latency!.rows.map((row) => [row.column.label, row.score]),
    [
      ["pi", "30s"],
      ["eve", "1m00s"],
    ],
  );
  assert.deepEqual(latency!.notes, ["over 1/2 tasks all harnesses completed"]);
  assert.deepEqual(
    tokens!.rows.map((row) => [row.column.label, row.score]),
    [
      ["pi", "700↑ 7↓"],
      ["eve", "1K↑ 10↓"],
    ],
  );
  const tables = renderDimensionTables(columns);
  assert.match(tables.latency, /\| a \| — \| \*\*50s\*\* \|/u);
  assert.match(tables.tokens, /\| a \| — \| \*\*900↑ 9↓\*\* \|/u);
  assert.match(
    tables.tokens,
    /\| Total \| 1K↑ 10↓ \(1\/2 trials\) \| \*\*2K↑ 16↓\*\* \|/u,
    "a total missing the crash is never bold",
  );
  assert.match(tables.resolved, /\| a \| 0\/1 \| \*\*1\/1\*\* \|/u, "the crash is a measured 0");

  // A peer that crashes fast is not faster or cheaper, so the subject that finished has no loss.
  const finished = column(
    "eve",
    [{ task: "t", reward: 0, ms: 60_000, tokens: [1000, 10] }],
    "current",
  );
  const fastCrash = column("pi", [
    { task: "t", reward: 0, ms: 1_000, tokens: [10, 1], status: "failed" },
  ]);
  assert.deepEqual(taskLosses(finished, [fastCrash]), []);
  const timedOut = column("pi", [
    { task: "t", reward: 0, ms: 1_000, tokens: [10, 1], status: "timeout" },
  ]);
  assert.deepEqual(
    taskLosses(finished, [timedOut]),
    [{ task: "t", reason: "slower and more tokens than pi" }],
    "a timeout is still a sample",
  );
});

test("correctness pairs live peers on shared attempts and own baselines by task (supporting pooled baselines)", () => {
  // Own-baseline comparison pairs by task so all measured trials from a live run and a (possibly
  // multi-run pooled) baseline contribute, without shrinking live peers' sample.
  const current = column(
    "eve@a",
    [
      { task: "t", attempt: 1, reward: 1, ms: 1 },
      { task: "t", attempt: 2, reward: 0, ms: 1 },
    ],
    "current",
    "eve",
  );
  const baseline = column(
    "eve@b",
    [{ task: "t", attempt: 1, reward: 1, ms: 1 }],
    "baseline",
    "eve",
  );
  const [resolved] = rankDimensions([current, baseline]);
  assert.deepEqual(
    resolved!.rows.map((row) => [row.column.label, row.position, row.score]),
    [["eve@a", 1, "1/2 (50%)"]],
  );
  assert.deepEqual(resolved!.notes, []);
  assert.equal(resolved!.commonTasks, 1);
  assert.deepEqual(
    resolved!.baselines.map((row) => [row.score, row.baselineScore, row.delta]),
    [["1/2 (50%)", "1/1 (100%)", "-50%"]],
  );
  const sameRun = column("pi", [{ task: "t", attempt: 1, reward: 1, ms: 1 }]);
  assert.deepEqual(
    rankDimensions([current, sameRun])[0]!.notes,
    ["over 1/2 task attempts all harnesses measured"],
    "this run's columns still share one sample",
  );

  // Pooled baseline normalizes tokens per run while keeping every attempt in correctness.
  const liveRun = column(
    "opencode",
    [
      { task: "t", attempt: 1, reward: 1, ms: 10_000, tokens: [100_000, 1_000] },
      { task: "t", attempt: 2, reward: 0, ms: 12_000, tokens: [100_000, 1_000] },
    ],
    "live",
    "opencode",
  );
  const pooledBaseline = column(
    "opencode@c (2 runs)",
    [
      { task: "t", attempt: 1, reward: 1, ms: 10_000, tokens: [100_000, 1_000] },
      { task: "t", attempt: 2, reward: 1, ms: 10_000, tokens: [100_000, 1_000] },
      { task: "t", attempt: 3, reward: 1, ms: 14_000, tokens: [100_000, 1_000] },
      { task: "t", attempt: 4, reward: 0, ms: 14_000, tokens: [100_000, 1_000] },
    ],
    "baseline",
    "opencode",
  );
  (pooledBaseline.result as { provenance?: unknown }).provenance = {
    execution: { attempts: 4, concurrency: 4, nativeBuild: false },
    harness: {},
    verifiers: { t: "sha256:v" },
    pooledRuns: [
      { job: "j2", attempts: 2 },
      { job: "j1", attempts: 2 },
    ],
  };
  const [pooledCorrectness, , pooledTokens] = rankDimensions([liveRun, pooledBaseline]);
  assert.deepEqual(
    pooledCorrectness!.baselines.map((b) => [b.score, b.baselineScore, b.delta]),
    [["1/2 (50%)", "3/4 (75%)", "-25%"]],
  );
  assert.deepEqual(
    pooledTokens!.baselines.map((b) => [b.score, b.baselineScore, b.delta]),
    [["200K↑ 2K↓", "200K↑ 2K↓", "±0"]],
  );

  // A column that measured nothing has no row and does not empty the others' sample.
  const empty = column("pi", [{ task: "t", attempt: 1, reward: null, ms: 1 }]);
  assert.deepEqual(
    rankDimensions([current, empty])[0]!.rows.map((row) => [row.column.label, row.score]),
    [["eve@a", "1/2 (50%)"]],
  );

  // Losses compare the attempts both columns measured: a gap in the subject is not a loss.
  const subject = column(
    "eve@a",
    [
      { task: "t", attempt: 1, reward: 1 },
      { task: "t", attempt: 2, reward: 1 },
      { task: "t", attempt: 3, reward: null },
    ],
    "current",
  );
  const peer = column("pi", [
    { task: "t", attempt: 1, reward: 1 },
    { task: "t", attempt: 2, reward: 1 },
    { task: "t", attempt: 3, reward: 1 },
  ]);
  assert.deepEqual(taskLosses(subject, [peer]), []);
  const better = column("pi", [
    { task: "t", attempt: 1, reward: 1 },
    { task: "t", attempt: 2, reward: 1 },
  ]);
  const worse = column(
    "eve@a",
    [
      { task: "t", attempt: 1, reward: 0 },
      { task: "t", attempt: 2, reward: 1 },
    ],
    "current",
  );
  assert.deepEqual(taskLosses(worse, [better]), [{ task: "t", reason: "lost to pi" }]);
});

test("fractional rewards rank by mean reward while keeping exact full-pass counts and pass metrics", () => {
  const strong = column("codex", [
    { task: "t1", attempt: 1, reward: 1, ms: 10_000 },
    { task: "t1", attempt: 2, reward: 0.8, ms: 10_000 },
    { task: "t2", attempt: 1, reward: 0.6, ms: 10_000 },
    { task: "t2", attempt: 2, reward: 0.6, ms: 10_000 },
  ]);
  const weaker = column("opencode", [
    { task: "t1", attempt: 1, reward: 0.5, ms: 10_000 },
    { task: "t1", attempt: 2, reward: 0.5, ms: 10_000 },
    { task: "t2", attempt: 1, reward: 0.25, ms: 10_000 },
    { task: "t2", attempt: 2, reward: 0.25, ms: 10_000 },
  ]);
  const [correctness] = rankDimensions([strong, weaker]);
  assert.deepEqual(
    correctness!.rows.map((r) => [r.column.label, r.position, r.score, r.delta]),
    [
      ["codex", 1, "75% (1/4 full)", "±0"],
      ["opencode", 2, "38% (0/4 full)", "-37%"],
    ],
  );
  assert.equal(correctness!.passK, 2);
  assert.equal(correctness!.rows[0]!.passAt, 0.5);
  assert.equal(correctness!.rows[0]!.passHat, 0);
  const tables = renderDimensionTables([strong, weaker]);
  assert.match(tables.resolved, /\*\*90% \(1\/2\)\*\*/u);
  assert.match(tables.resolved, /\*\*75% \(1\/4\)\*\*/u);
});
