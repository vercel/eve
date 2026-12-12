import assert from "node:assert/strict";
import test from "node:test";

import {
  commentMarkdown,
  comparisonColumns,
  contenderSelection,
  failureSection,
  MAX_COMMENT_CHARS,
  statusLine,
} from "./comment.mjs";
import { reportMarkdown } from "./action-runner.mjs";

const sha = "3dd3653a".padEnd(40, "0");
const baselineSha = "b".repeat(40);
const runUrl = "https://github.com/vercel/eve/actions/runs/35782557149";

function trial(harness, task, { reward = 1, ms = 60_000, tokens, status = "completed" } = {}) {
  return {
    task,
    attempt: 1,
    harness,
    model: "google/gemini-3.8-flash",
    reward,
    agent: { status, exitCode: status === "completed" ? 0 : 1, durationMs: ms },
    verifier: { status: "completed", exitCode: 0, durationMs: 1 },
    ...(tokens
      ? { usage: { inputTokens: tokens[0], outputTokens: tokens[1], cachedTokens: 0, costUsd: 0 } }
      : {}),
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:00.000Z",
  };
}

function result(harness, trials, revision = sha) {
  return {
    job: `ci-${harness}`,
    harness,
    model: "google/gemini-3.8-flash",
    dataset: { name: "swe-lean", version: "v3", commit: "d".repeat(40) },
    trials,
    summary: {
      tasks: trials.length,
      attempts: trials.length,
      resolved: trials.filter((t) => t.reward === 1).length,
      meanReward: 0,
    },
    provenance: {
      source: { repository: "vercel/eve", revision, path: "packages/eve" },
      run: { repository: "vercel/eve", id: "35782557149", attempt: 1, url: runUrl },
      execution: {
        attempts: 1,
        concurrency: 4,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      harness: {},
      verifiers: {},
    },
  };
}

/** Current eve, opencode, pi without tokens, and a stored eve baseline over three tasks. */
function fixture() {
  const current = result("eve", [
    trial("eve", "cancel-async-tasks", { reward: 0, ms: 248_000, tokens: [5_000_000, 60_000] }),
    trial("eve", "dossier", { ms: 200_000, tokens: [500_000, 11_000] }),
    trial("eve", "git-multibranch", { ms: 300_000, tokens: [6_000_000, 56_000] }),
  ]);
  const opencode = result("opencode", [
    trial("opencode", "cancel-async-tasks", { ms: 86_000, tokens: [4_000_000, 5_000] }),
    trial("opencode", "dossier", { ms: 100_000, tokens: [200_000, 1_000] }),
    trial("opencode", "git-multibranch", { ms: 90_000, tokens: [6_000_000, 10_000] }),
  ]);
  const pi = result("pi", [
    trial("pi", "cancel-async-tasks", { ms: 120_000 }),
    trial("pi", "dossier", { ms: 150_000 }),
    trial("pi", "git-multibranch", { reward: null, status: "failed", ms: 5_000 }),
  ]);
  const baseline = result(
    "eve",
    [
      trial("eve", "cancel-async-tasks", { ms: 233_000, tokens: [7_000_000, 90_000] }),
      trial("eve", "dossier", { ms: 210_000, tokens: [800_000, 20_000] }),
      trial("eve", "git-multibranch", { ms: 280_000, tokens: [9_000_000, 79_000] }),
    ],
    baselineSha,
  );
  return {
    schemaVersion: "5",
    status: "comparable",
    manifest: {
      model: "google/gemini-3.8-flash",
      source: { repository: "vercel/eve", revision: sha, path: "packages/eve" },
    },
    harnesses: ["eve", "opencode", "pi"],
    results: { eve: current, opencode, pi },
    assessments: {
      eve: {
        status: "comparable",
        baseline,
        deltas: [],
        compatibility: { compatible: true, issues: [] },
      },
      opencode: { status: "measured", baseline: null, deltas: null, compatibility: null },
      pi: { status: "incomplete", baseline: null, deltas: null, compatibility: null },
    },
    comparison: {
      references: [],
      compatible: true,
      comparison: {
        compatible: true,
        complete: false,
        results: [current, opencode, pi],
        issues: [],
      },
    },
    diagnostics: [
      {
        harness: "eve",
        task: "cancel-async-tasks",
        attempt: 1,
        status: "reward 0",
        directory: "trials/eve/cancel-async-tasks/1",
        files: ["agent.log"],
        error: null,
        note: null,
      },
      {
        harness: "pi",
        task: "git-multibranch",
        attempt: 1,
        status: "incomplete",
        directory: "trials/pi/git-multibranch/1",
        files: [],
        error: "agent running: Sandbox benchmark worker exited 1: eve build failed",
        note: null,
      },
    ],
    investigate: { url: runUrl, command: `eve-bench trials logs ${runUrl}` },
    issues: [],
    store: { status: "resolved", baselines: {}, references: [], issues: [], published: {} },
  };
}

test("columns: current eve-family as @ref7, other live harnesses bare, baselines as @<baseline ref7>", () => {
  assert.deepEqual(
    comparisonColumns(fixture()).map((column) => [column.label, column.role]),
    [
      ["eve@3dd3653", "current"],
      ["opencode", "live"],
      ["pi", "live"],
      ["eve@bbbbbbb", "baseline"],
    ],
  );
});

test("the comment follows the owner's template", () => {
  const markdown = commentMarkdown(fixture());
  const lines = markdown.split("\n");
  assert.equal(lines[0], "# eve benchmark");
  assert.equal(lines[2], "| Model | Dataset | Harnesses | Source |");
  assert.equal(
    lines[4],
    `| \`google/gemini-3.8-flash\` | \`swe-lean@v3\` | \`eve@3dd3653\`, \`opencode\`, \`pi\`, \`eve@bbbbbbb\` | [Run](${runUrl}) |`,
  );
  assert.doesNotMatch(markdown, /^> ⚠️/mu, "no status line when comparable");
  assert.match(markdown, /\n# Results\n\n## Correctness\n/u);

  const section = (title) => markdown.split(`\n## ${title}\n`)[1].split("\n## ")[0];
  const correctness = section("Correctness");
  // Only this run's columns rank, and every Δ is the distance from the winner among them. pi's
  // unmeasured git-multibranch removes that attempt from every ranked column, so all rank on 2/3.
  // The stored baseline is compared with eve alone, on the three attempts both measured.
  assert.match(
    correctness,
    /^\n\| Harness \| Position \| Score \| Δ \| 95% CI \|\n\| --- \| ---: \| ---: \| ---: \| ---: \|\n\| `opencode` \| 1st \| 2\/2 \(100%\) \| ±0 \| — \|\n\| `pi` \| 1st \| 2\/2 \(100%\) \| ±0 \| — \|\n\| `eve@3dd3653` \(Current\) \| 2nd \| 1\/2 \(50%\) \| -50% \| — \|\n\n_over 2\/3 task attempts all harnesses measured_\n\n\| Harness \| Score \| Own baseline \| Baseline score \| Δ \| 95% CI \|\n\| --- \| ---: \| ---: \| ---: \| ---: \| ---: \|\n\| `eve@3dd3653` \| 2\/3 \(67%\) \| `eve@bbbbbbb` \| 3\/3 \(100%\) \| -33% \| — \|\n\n_Own baseline: [^\n]*_\n\n<details><summary>All harnesses and tasks<\/summary>/u,
  );
  assert.match(
    correctness,
    /\| cancel-async-tasks \| 0\/1 \| \*\*1\/1\*\* \| \*\*1\/1\*\* \| \*\*1\/1\*\* \|/u,
    "ties are all bold; the loser is not",
  );
  assert.match(
    correctness,
    /\| git-multibranch \| \*\*1\/1\*\* \| \*\*1\/1\*\* \| — \| \*\*1\/1\*\* \|/u,
    "a gap never wins",
  );
  assert.match(
    correctness,
    /\| Total over 2\/3 shared attempts \| 1\/2 \| \*\*2\/2\*\* \| \*\*2\/2\*\* \| \*\*2\/2\*\* \|\n\n<\/details>\n$/u,
    "rates tie at 100% on the shared attempts",
  );

  // Latency: pi's refused git-multibranch shrinks the common set to 2/3 tasks; medians are over those.
  const latency = section("Latency");
  assert.match(
    latency,
    /\n\| `opencode` \(Winner\) \| 1st \| 1m33s \| ±0 \| — \|\n\| `pi` \| 2nd \| 2m15s \| \+42s \| — \|\n\| `eve@3dd3653` \(Current\) \| 3rd \| 3m44s \| \+2m11s \| — \|\n\n_over 2\/3 tasks all harnesses completed_\n\n\| Harness \| Score \| Own baseline[^\n]*\n[^\n]*\n\| `eve@3dd3653` \| 4m08s \| `eve@bbbbbbb` \| 3m53s \| \+15s \| — \|\n\n_Own baseline: [^\n]*_\n\n<details>/u,
  );
  assert.match(latency, /\| cancel-async-tasks \| 4m08s \| \*\*1m26s\*\* \| 2m00s \| 3m53s \|/u);
  assert.match(latency, /\| Median \| 4m08s \| \*\*1m30s\*\* \| 2m15s \| 3m53s \|/u);

  // Tokens: pi reports none and is named; the current row still beats its own baseline.
  const tokens = section("Token usage");
  assert.match(
    tokens,
    /\n\| `opencode` \(Winner\) \| 1st \| 10.2M↑ 16K↓ \| ±0 \| — \|\n\| `eve@3dd3653` \(Current\) \| 2nd \| 11.5M↑ 127K↓ \| \+1.3M↑ \+111K↓ \| — \|\n\n_`pi` reports no tokens_\n\n\| Harness[^\n]*\n[^\n]*\n\| `eve@3dd3653` \| 11.5M↑ 127K↓ \| `eve@bbbbbbb` \| 16.8M↑ 189K↓ \| -5.3M↑ -62K↓ \| — \|\n/u,
  );
  assert.match(tokens, /\| Total \| 11.5M↑ 127K↓ \| \*\*10.2M↑ 16K↓\*\* \| — \| 16.8M↑ 189K↓ \|/u);

  assert.match(
    markdown,
    /\n## Compared inputs\n\nINCOMPLETE: controls match, but some trials are unmeasured[^\n]*every harness measured\.\n/u,
  );
  assert.match(
    markdown,
    new RegExp(
      `\\n## Diagnostics\\n\\n<details><summary>4 trials to inspect</summary>\\n\\n- eve/cancel-async-tasks#1 \\(reward 0; lost to opencode, pi, eve@bbbbbbb\\):\\n    \`\`\`\\n    eve-bench trials logs ${runUrl} --harness eve --task cancel-async-tasks\\n    \`\`\`\\n- pi/git-multibranch#1 \\(incomplete\\):\\n    Error: agent running: Sandbox benchmark worker exited 1: eve build failed\\n    No logs captured\\.\\n    \`\`\`\\n    eve-bench trials logs ${runUrl} --harness pi --task git-multibranch\\n    \`\`\`\\n`,
      "u",
    ),
  );
  assert.match(
    markdown,
    /\n- eve\/git-multibranch#1 \(slower and more tokens than opencode\):\n/u,
    "losses from #49 stay listed",
  );
  assert.doesNotMatch(markdown, /Investigate locally/u);
  assert.ok(markdown.endsWith(`\n<sub>More details on the [workflow run](${runUrl})</sub>\n`));
  assert.ok(markdown.length < MAX_COMMENT_CHARS);
});

test("failures surface under the header; local runs have no run link", () => {
  const report = fixture();
  report.status = "incomplete";
  report.issues = ["pi measurement git-multibranch#1 is incomplete: eve build failed <x>"];
  for (const result of Object.values(report.results)) delete result.provenance.run;
  report.investigate = { command: "eve-bench trials logs .generated/sandbox/run" };
  const markdown = commentMarkdown(report);
  assert.match(
    markdown,
    /\| \[Run\]|\| — \|\n\n> ⚠️ Incomplete: pi measurement git-multibranch#1 is incomplete: eve build failed &lt;x&gt;\n/u,
  );
  assert.match(markdown, /\| `eve@3dd3653`, `opencode`, `pi`, `eve@bbbbbbb` \| — \|/u);
  assert.match(
    markdown,
    /    eve-bench trials logs \.generated\/sandbox\/run --harness pi --task git-multibranch\n/u,
  );
  assert.doesNotMatch(markdown, /<sub>More details/u);
  assert.equal(
    statusLine({ status: "incompatible", issues: ["execution vcpus differs"] }),
    "> ⚠️ Incompatible: execution vcpus differs",
  );
  assert.equal(statusLine({ status: "measured", issues: ["x"] }), null);
});

test("the comment stays under GitHub's limit by truncating diagnostics", () => {
  const report = fixture();
  report.diagnostics = Array.from({ length: 2_000 }, (_, index) => ({
    harness: "pi",
    task: `task-${index}`,
    attempt: 1,
    status: "reward 0",
    directory: null,
    files: [],
    error: "x".repeat(200),
    note: null,
  }));
  const markdown = commentMarkdown(report);
  assert.ok(markdown.length <= MAX_COMMENT_CHARS, `comment is ${markdown.length} chars`);
  assert.match(markdown, /\n- … \d+ more in the workflow run\n\n<\/details>\n\n<sub>More details/u);
});

test("contenders limit the ranking rows to the winner, first at ±0, then the named columns", async () => {
  const report = fixture();
  report.manifest.contenders = ["eve@baseline", "eve@head"];
  const markdown = commentMarkdown(report);
  const section = (title) => markdown.split(`\n## ${title}\n`)[1].split("\n<details>")[0];
  // opencode wins latency but is not a contender: it leads at ±0 and the contenders follow by
  // position. `eve@baseline` selects eve's own-baseline comparison, never a ranking row.
  assert.equal(
    section("Latency"),
    [
      "",
      "| Harness | Position | Score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| `opencode` (Winner) | 1st | 1m33s | ±0 | — |",
      "| `eve@3dd3653` (Current) | 3rd | 3m44s | +2m11s | — |",
      "",
      "_over 2/3 tasks all harnesses completed_",
      "",
      "| Harness | Score | Own baseline | Baseline score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      "| `eve@3dd3653` | 4m08s | `eve@bbbbbbb` | 3m53s | +15s | — |",
      "",
      "_Own baseline: the same harness's stored result from earlier run(s), paired by task and never ranked_",
      "",
    ].join("\n"),
  );
  // Correctness: opencode and pi tie for 1st (so no sole Winner badge); opencode leads at ±0.
  assert.equal(
    section("Correctness"),
    [
      "",
      "| Harness | Position | Score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| `opencode` | 1st | 2/2 (100%) | ±0 | — |",
      "| `eve@3dd3653` (Current) | 2nd | 1/2 (50%) | -50% | — |",
      "",
      "_over 2/3 task attempts all harnesses measured_",
      "",
      "| Harness | Score | Own baseline | Baseline score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      "| `eve@3dd3653` | 2/3 (67%) | `eve@bbbbbbb` | 3/3 (100%) | -33% | — |",
      "",
      "_Own baseline: the same harness's stored result from earlier run(s), paired by task and never ranked_",
      "",
    ].join("\n"),
  );
  assert.equal(
    section("Token usage"),
    [
      "",
      "| Harness | Position | Score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| `opencode` (Winner) | 1st | 10.2M↑ 16K↓ | ±0 | — |",
      "| `eve@3dd3653` (Current) | 2nd | 11.5M↑ 127K↓ | +1.3M↑ +111K↓ | — |",
      "",
      "_`pi` reports no tokens_",
      "",
      "| Harness | Score | Own baseline | Baseline score | Δ | 95% CI |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      "| `eve@3dd3653` | 11.5M↑ 127K↓ | `eve@bbbbbbb` | 16.8M↑ 189K↓ | -5.3M↑ -62K↓ | — |",
      "",
      "_Own baseline: the same harness's stored result from earlier run(s), paired by task and never ranked_",
      "",
    ].join("\n"),
  );
  // Without `@baseline`, the comment omits the own-baseline table.
  const headOnly = fixture();
  headOnly.manifest.contenders = ["eve@head"];
  assert.doesNotMatch(commentMarkdown(headOnly), /Own baseline/u);
  // Detail tables keep every column.
  assert.match(markdown, /\| Task \| eve@3dd3653 \| opencode \| pi \| eve@bbbbbbb \|/u);
  // Header still lists every column.
  assert.match(markdown, /\| `eve@3dd3653`, `opencode`, `pi`, `eve@bbbbbbb` \|/u);

  // The winner already a contender adds no extra row.
  const onlyOpencode = fixture();
  onlyOpencode.manifest.contenders = ["opencode", "eve@head"];
  const latency = commentMarkdown(onlyOpencode).split("\n## Latency\n")[1].split("\n<details>")[0];
  assert.equal(latency.split("\n").filter((line) => line.startsWith("| `")).length, 2);
  assert.match(
    latency,
    /^\n\| Harness[^\n]*\n[^\n]*\n\| `opencode` \(Winner\) \| 1st \|/u,
    "a winning contender leads, marked Winner",
  );

  // report.md keeps every row, still led by the winner.
  const full = await reportMarkdown({ ...report, store: report.store, issues: [] });
  assert.match(
    full,
    /## Latency\n\n\| Harness[^\n]*\n[^\n]*\n\| `opencode` \(Winner\) \| 1st \| 1m33s \| ±0 \| — \|\n\| `pi` \| 2nd \| 2m15s \| \+42s \| — \|/u,
  );
});

test("a competitor's stored baseline is never ranked or named winner, however well it scored", async () => {
  // vercel/eve run 41719837910: opencode's stored 32/36 led every table as "Baseline, Winner" and
  // eve's Δ was measured against it, while opencode scored 26/36 in the same run.
  const report = fixture();
  const storedSha = "55dc41f".padEnd(40, "0");
  report.results.opencode.trials[0] = trial("opencode", "cancel-async-tasks", {
    reward: 0,
    ms: 86_000,
    tokens: [4_000_000, 5_000],
  });
  const stored = result(
    "opencode",
    [
      trial("opencode", "cancel-async-tasks", { ms: 10_000, tokens: [10_000, 100] }),
      trial("opencode", "dossier", { ms: 10_000, tokens: [10_000, 100] }),
      trial("opencode", "git-multibranch", { ms: 10_000, tokens: [10_000, 100] }),
    ],
    storedSha,
  );
  report.assessments.opencode = {
    status: "comparable",
    baseline: stored,
    deltas: [],
    compatibility: { compatible: true, issues: [] },
  };
  report.manifest.contenders = ["eve@baseline", "eve@head"];
  const markdown = commentMarkdown(report);
  const rankingOf = (title) => markdown.split(`\n## ${title}\n`)[1].trimStart().split("\n\n")[0];
  // Within the run, pi resolved the most; eve's Δ is measured against pi, not the stored opencode.
  assert.equal(
    rankingOf("Correctness").split("\n")[2],
    "| `pi` (Winner) | 1st | 2/2 (100%) | ±0 | — |",
  );
  assert.equal(
    rankingOf("Correctness").split("\n")[3],
    "| `eve@3dd3653` (Current) | 2nd | 1/2 (50%) | -50% | — |",
  );
  assert.match(rankingOf("Latency"), /^\| `opencode` \(Winner\) \| 1st \| 1m33s \|/mu);
  assert.match(rankingOf("Token usage"), /^\| `opencode` \(Winner\) \| 1st \| 10.2M↑ 16K↓ \|/mu);
  assert.doesNotMatch(
    markdown,
    /opencode@55dc41f` \(|\(Baseline|lost to [^)]*opencode@55dc41f|than [^)]*opencode@55dc41f/u,
  );
  assert.match(
    markdown,
    /\| Task \| eve@3dd3653 \| opencode \| pi \| eve@bbbbbbb \| opencode@55dc41f \|/u,
    "the per-task tables keep the stored column",
  );

  // The job summary lists every harness against its own baseline, opencode included.
  const summary = await reportMarkdown({ ...report, issues: [] });
  const correctness = summary.split("\n## Correctness\n")[1].split("<details>")[0];
  assert.match(correctness, /\n\| `pi` \(Winner\) \| 1st \|/u);
  assert.doesNotMatch(
    correctness,
    /^\| `(?:eve@bbbbbbb|opencode@55dc41f)` \| [0-9]+(?:st|nd|rd|th) \|/mu,
    "no stored column takes a position",
  );
  assert.match(
    correctness,
    /\n\| `eve@3dd3653` \| 2\/3 \(67%\) \| `eve@bbbbbbb` \| 3\/3 \(100%\) \| -33% \| — \|\n\| `opencode` \| 2\/3 \(67%\) \| `opencode@55dc41f` \| 3\/3 \(100%\) \| -33% \| — \|\n/u,
  );
});

test("@store selects a store-reference column, not a live one", () => {
  const report = fixture();
  const reference = { ...report.results.opencode, harness: "codex" };
  report.comparison = {
    compatible: true,
    issues: [],
    comparison: { compatible: true, results: [reference] },
  };
  const columns = comparisonColumns(report);
  const store = columns.find((column) => column.result === reference);
  assert.equal(store?.role, "store");
  assert.deepEqual(contenderSelection(columns, ["codex@store", "codex", "opencode@store"]), {
    columns: [store],
    missing: ["codex", "opencode@store"],
  });
});

test("a contender absent from the run is noted; empty contenders keep every row", () => {
  const report = fixture();
  report.assessments["eve"] = {
    status: "measured",
    baseline: null,
    deltas: null,
    compatibility: null,
  };
  report.manifest.contenders = ["eve@baseline", "eve@head", "pi@store"];
  const columns = comparisonColumns(report);
  assert.deepEqual(contenderSelection(columns, report.manifest.contenders), {
    columns: [columns[0]],
    missing: ["eve@baseline", "pi@store"],
  });
  const markdown = commentMarkdown(report);
  assert.match(
    markdown,
    /\| `opencode` \(Winner\) \| 1st \| 1m33s \| ±0 \| — \|\n\| `eve@3dd3653` \(Current\) \| 3rd \| 3m44s \| \+2m11s \| — \|\n\n_over 2\/3 tasks all harnesses completed; `eve@baseline`: not in this run; `pi@store`: not in this run_\n/u,
  );
  assert.equal(contenderSelection(columns, []), undefined);
  assert.equal(
    commentMarkdown({ ...fixture(), manifest: { ...fixture().manifest, contenders: [] } }),
    commentMarkdown(fixture()),
  );
});

test("a run that measured nothing posts only the failure and its cause", async () => {
  const report = fixture();
  for (const harness of report.harnesses)
    report.results[harness] = { ...report.results[harness], trials: [] };
  report.status = "incomplete";
  report.issues = [
    "eve: missing measurement cancel-async-tasks#1",
    "pi: missing measurement git-multibranch#5",
    [
      "eve: prepare benchmark harness bundle: node exited 1: file:///vercel/eve-bench/src/harnesses/eve/index.ts:315",
      "      throw new Error(",
      "            ^",
      "",
      "Error: eve requires resolved node_modules/eve after the workspace install.",
      "    at installed (file:///vercel/eve-bench/src/harnesses/eve/index.ts:315:13)",
      "    at async prepareInstalled (file:///vercel/eve-bench/src/harnesses/eve/index.ts:441:16)",
      "",
      "Node.js v24.21.0",
    ].join("\n"),
  ];
  const markdown = commentMarkdown(report);
  assert.match(markdown, /^# eve benchmark\n/u);
  assert.match(markdown, /> ❌ Failed: no trial produced a result\./u);
  assert.ok(
    markdown.includes(
      "```text\neve: prepare benchmark harness bundle: node exited 1: eve requires resolved node_modules/eve after the workspace install.\n```",
    ),
    markdown,
  );
  assert.doesNotMatch(markdown, /file:\/\/\/|throw new Error|\^/u, "no source excerpt");
  assert.doesNotMatch(
    markdown,
    / at installed|Node\.js v24|missing measurement/u,
    "no stack frames or per-trial fallout",
  );
  assert.doesNotMatch(markdown, /# Results|No data|Diagnostics|⚠️/u, "no result sections");
  assert.match(
    markdown,
    /More details on the \[workflow run\]\(https:\/\/github\.com\/vercel\/eve\/actions\/runs\/35782557149\)/u,
  );

  const summary = await reportMarkdown(report);
  const failure = failureSection(report).join("\n");
  assert.ok(
    markdown.includes(failure) && summary.includes(failure),
    "the comment and summary share one failure block",
  );
  assert.doesNotMatch(
    summary,
    /<details>|## Result store| at installed/u,
    "the job summary has no result sections either",
  );
});

test("a run with any recorded trial still renders its results", () => {
  const report = fixture();
  assert.match(commentMarkdown(report), /# Results/u);
  assert.doesNotMatch(commentMarkdown(report), /Failed: no trial produced a result/u);
  assert.equal(failureSection(report), null);
});

test("a failure with only missing measurements still says why", () => {
  const report = fixture();
  for (const harness of report.harnesses)
    report.results[harness] = { ...report.results[harness], trials: [] };
  report.status = "incomplete";
  report.issues = [
    "eve: missing measurement cancel-async-tasks#1",
    "pi: missing measurement git-multibranch#5",
  ];
  assert.deepEqual(failureSection(report), [
    "> ❌ Failed: no trial produced a result.",
    "",
    "```text",
    "eve: missing measurement cancel-async-tasks#1",
    "```",
  ]);
  report.issues = [];
  assert.deepEqual(failureSection(report), ["> ❌ Failed: no trial produced a result."]);
});

test("per-trial fallout under an agent-label harness name is not the failure cause", () => {
  const report = fixture();
  for (const harness of report.harnesses)
    report.results[harness] = { ...report.results[harness], trials: [] };
  report.status = "incomplete";
  report.issues = [
    "v2[A=1,V2_DELEGATION=subagents]: missing measurement fix-git#1",
    "eve@0.64.0: missing measurement fix-git#2",
    "eve: sandbox creation failed",
  ];
  assert.deepEqual(failureSection(report), [
    "> ❌ Failed: no trial produced a result.",
    "",
    "```text",
    "eve: sandbox creation failed",
    "```",
  ]);
});

test("model none reads the same in the comment and the job summary", async () => {
  const report = fixture();
  report.manifest = { ...report.manifest, model: "none", modelVersion: null };
  for (const harness of report.harnesses)
    report.results[harness] = { ...report.results[harness], model: "none" };
  assert.match(
    commentMarkdown(report),
    /\| `none requested; each agent ran its authored models` \|/u,
  );
  assert.match(
    await reportMarkdown(report),
    /Model: none requested; each agent ran its authored models/u,
  );
});

test("overhead is a compact section after the rankings, in the comment and the job summary", async () => {
  const report = fixture();
  const withOverhead = (result, overhead) => ({
    ...result,
    trials: result.trials.map((trial) => ({ ...trial, overhead })),
  });
  report.results["eve"] = withOverhead(report.results["eve"], {
    firstStepInputTokens: 8499,
    modelSteps: 4,
    toolCalls: { bash: 3 },
  });
  report.results.opencode = withOverhead(report.results.opencode, {
    firstStepInputTokens: 10_481,
    modelSteps: 6,
    toolCalls: { execute: 5 },
  });
  const markdown = commentMarkdown(report);
  const overhead = markdown.split("\n## Overhead\n")[1].split("\n## ")[0];
  assert.ok(markdown.indexOf("\n## Token usage\n") < markdown.indexOf("\n## Overhead\n"));
  assert.match(
    overhead,
    /\n\| `eve@3dd3653` \| 8K \| 4 \| 3 \| bash 9 \|\n\| `opencode` \| 10K \| 6 \| 5 \| execute 15 \|\n\| `pi` \| — \| — \| — \| — \|\n\| `eve@bbbbbbb` \| — \| — \| — \| — \|\n/u,
  );
  // Contenders narrow the rankings, not overhead: it has no winner, and the cross-harness view is the point.
  report.manifest.contenders = ["eve@head"];
  assert.match(commentMarkdown(report).split("\n## Overhead\n")[1], /`opencode` \| 10K/u);
  assert.match(
    (await reportMarkdown({ ...report, issues: [] })).split("\n## Overhead\n")[1],
    /`opencode` \| 10K/u,
  );
});

test("compaction is a section after overhead, in the comment and the job summary", async () => {
  const report = fixture();
  const compaction = {
    count: 2,
    failed: 1,
    triggerTokens: [100_000, 120_000],
    latencyMs: [4000, 6000],
    postCompaction: { steps: 10, inputTokens: 1000, cachedTokens: 500 },
    overflowErrors: 1,
  };
  report.results.eve = {
    ...report.results.eve,
    trials: report.results.eve.trials.map((trial) => ({ ...trial, compaction })),
  };
  assert.doesNotMatch(commentMarkdown(fixture()), /## Compaction/u);
  const markdown = commentMarkdown(report);
  assert.ok(markdown.indexOf("\n## Overhead\n") < markdown.indexOf("\n## Compaction\n"));
  const section = markdown.split("\n## Compaction\n")[1].split("\n## ")[0];
  assert.match(section, /\n\| `eve@3dd3653` \| 2 \| 110K \| 5\.0s \| 50.0% \| 3 \| 3 \|\n/u);
  assert.match(section, /\n\| `opencode` \| — \| — \| — \| — \| — \| — \|\n/u);
  assert.match(
    (await reportMarkdown({ ...report, issues: [] })).split("\n## Compaction\n")[1],
    /`eve@3dd3653` \| 2/u,
  );
});

test("report.json summarizes each live harness's overhead beside its per-trial values", async () => {
  const { buildReport, assessHarness } = await import("./action-runner.mjs");
  const live = result("pi", [
    {
      ...trial("pi", "dossier"),
      overhead: { firstStepInputTokens: 2591, modelSteps: 2, toolCalls: { write: 1 } },
    },
  ]);
  const manifest = { mode: "measurement", tasks: ["dossier"], attempts: 1 };
  const report = buildReport(manifest, [assessHarness(manifest, live)]);
  assert.deepEqual(report.results.pi.trials[0].overhead, {
    firstStepInputTokens: 2591,
    modelSteps: 2,
    toolCalls: { write: 1 },
  });
  assert.deepEqual(report.overhead.pi, {
    trials: 1,
    firstStepInputTokens: { reported: 1, median: 2591 },
    modelSteps: { reported: 1, median: 2, total: 2 },
    toolCalls: { reported: 1, median: 1, total: 1, byTool: { write: 1 } },
  });
});

test("report.json summarizes each live harness's compaction beside its per-trial values", async () => {
  const { buildReport, assessHarness } = await import("./action-runner.mjs");
  const compaction = {
    count: 1,
    failed: 0,
    triggerTokens: [90_000],
    latencyMs: [3000],
    postCompaction: { steps: 5, inputTokens: 400, cachedTokens: 100 },
    overflowErrors: 0,
  };
  const live = result("pi", [{ ...trial("pi", "dossier"), compaction }]);
  const manifest = { mode: "measurement", tasks: ["dossier"], attempts: 1 };
  const report = buildReport(manifest, [assessHarness(manifest, live)]);
  assert.deepEqual(report.results.pi.trials[0].compaction, compaction);
  assert.deepEqual(report.compaction.pi, {
    trials: 1,
    reported: 1,
    compactionsPerTrial: 1,
    triggerTokensMedian: 90_000,
    latencyMsMedian: 3000,
    cacheReuse: 0.25,
    overflowErrors: 0,
    failed: 0,
  });
});
