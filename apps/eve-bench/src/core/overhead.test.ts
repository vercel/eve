import assert from "node:assert/strict";
import test from "node:test";

import type { ComparisonColumn } from "./dimension-tables.ts";
import {
  canonicalToolCalls,
  canonicalToolName,
  renderOverheadTable,
  summarizeOverhead,
} from "./overhead.ts";
import type { JobResult, OverheadMetrics, TrialResult } from "./result.ts";

function trial(
  attempt: number,
  overhead?: OverheadMetrics,
  status: TrialResult["agent"]["status"] = "completed",
  task = "t",
): TrialResult {
  const entry: {
    task: string;
    attempt: number;
    harness: string;
    model: string;
    reward: number;
    agent: TrialResult["agent"];
    verifier: TrialResult["verifier"];
    usage: NonNullable<TrialResult["usage"]>;
    overhead?: OverheadMetrics;
    startedAt: string;
    finishedAt: string;
  } = {
    task,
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
  if (overhead) entry.overhead = overhead;
  return entry;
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

test("overhead summarizes medians and totals over attempts that completed or timed out", () => {
  const summary = summarizeOverhead([
    trial(1, { firstStepInputTokens: 8499, modelSteps: 3, toolCalls: { bash: 2 } }),
    trial(
      2,
      { firstStepInputTokens: 8501, modelSteps: 6, toolCalls: { bash: 3, read_file: 2 } },
      "timeout",
    ),
    // A crash before finishing is not an efficiency sample, so its missing overhead cannot blank the rest.
    trial(3, undefined, "failed"),
  ]);
  assert.deepEqual(summary, {
    trials: 2,
    firstStepInputTokens: { reported: 2, median: 8500 },
    modelSteps: { reported: 2, median: 4.5, total: 9 },
    toolCalls: { reported: 2, median: 3.5, total: 7, byTool: { bash: 5, read_file: 2 } },
  });
});

test("overhead medians are the median of per-task medians, so a task's attempt count carries no weight", () => {
  const steps = (task: string, attempt: number, modelSteps: number) =>
    trial(attempt, { modelSteps }, "completed", task);
  // Pooled, these five trials have median 10; per task they are 2, 3, and 10, so the median is 3.
  const summary = summarizeOverhead([
    steps("a", 1, 2),
    steps("b", 1, 3),
    steps("c", 1, 10),
    steps("c", 2, 10),
    steps("c", 3, 10),
  ]);
  assert.deepEqual(summary.modelSteps, { reported: 5, median: 3, total: 35 });
});

test("overhead a sampled trial does not report is withheld, never summarized from the rest or taken as zero", () => {
  const summary = summarizeOverhead([
    trial(1, { firstStepInputTokens: 2591, modelSteps: 2, toolCalls: { write: 1 } }),
    trial(2, { modelSteps: 0, toolCalls: {} }),
    trial(3),
  ]);
  assert.deepEqual(summary.firstStepInputTokens, { reported: 1, median: null });
  assert.deepEqual(summary.modelSteps, { reported: 2, median: null, total: null });
  assert.deepEqual(summary.toolCalls, { reported: 2, median: null, total: null, byTool: null });
  assert.deepEqual(summarizeOverhead([]).modelSteps, { reported: 0, median: null, total: null });
});

test("the overhead table shows medians, the most-called tools, and — for unreported columns", () => {
  const table = renderOverheadTable([
    column("eve@4fcc198", [
      trial(1, { firstStepInputTokens: 8499, modelSteps: 3, toolCalls: { bash: 2 } }),
      trial(2, {
        firstStepInputTokens: 8659,
        modelSteps: 4,
        toolCalls: { bash: 2, code__grep: 1, read_file: 1, write_file: 1 },
      }),
    ]),
    column("pi", [trial(1, { firstStepInputTokens: 2591, modelSteps: 2, toolCalls: {} })]),
    column("opencode@cfc05b6", [trial(1)]),
  ]);
  assert.equal(
    table,
    [
      "| Harness | First-step input | Model steps | Tool calls | Top tools (total) |",
      "| --- | ---: | ---: | ---: | --- |",
      "| `eve@4fcc198` | 9K | 3.5 | 3.5 | bash 4, code\\_\\_grep 1, read\\_file 1 |",
      "| `pi` | 3K | 2 | 0 | none |",
      "| `opencode@cfc05b6` | — | — | — | — |",
      "",
      "_Median across tasks of each task's per-trial median, over attempts that completed or timed out, from each harness's root session; first-step input is the prompt before any task history, cache included. — when any of those attempts does not report the value._",
      "",
      "_Tool calls are the tools each harness ran: every call its model made, with a call that ran other tools (OpenCode's code-mode `execute`) counted as the calls it ran; task MCP tools are named `<server>.<tool>`._",
    ].join("\n"),
  );
  // Results recorded before overhead existed render no section at all.
  assert.equal(renderOverheadTable([column("pi", [trial(1)])]), undefined);
});

test("task MCP tools get one <server>.<tool> name across harnesses, and only when the mapping is exact", () => {
  const servers = ["d0-fixture"];
  // eve, OpenCode code mode, pi's built-in MCP, stored pi-mcp-extension results, and fx (which keeps the server's `-`).
  for (const name of [
    "d0-fixture__fixture_execute_sql",
    "d0-fixture.fixture_execute_sql",
    "mcp__d0_fixture__fixture_execute_sql",
    "mcp_d0_fixture_fixture_execute_sql",
    "mcp_d0-fixture_fixture_execute_sql",
  ]) {
    assert.equal(canonicalToolName(name, servers), "d0-fixture.fixture_execute_sql", name);
  }
  // Built-in tools, unknown servers, and names pi or fx may have truncated stay as they are.
  for (const name of [
    "bash",
    "eve__search",
    "mcp_other_tool",
    "mcp__other__tool",
    `mcp__d0_fixture__${"x".repeat(47)}`,
    `mcp_d0_fixture_${"x".repeat(50)}`,
    `mcp_d0-fixture_${"x".repeat(49)}`,
  ]) {
    assert.equal(canonicalToolName(name, servers), name);
  }
  assert.equal(canonicalToolName("anything", []), "anything");
  // Two servers that could both own the name: ambiguous, so it is left alone.
  assert.equal(canonicalToolName("mcp_a_b_tool", ["a", "a_b"]), "mcp_a_b_tool");
  assert.deepEqual(
    canonicalToolCalls(
      { "d0-fixture__fixture_execute_sql": 2, "d0-fixture.fixture_execute_sql": 1, bash: 4 },
      servers,
    ),
    {
      "d0-fixture.fixture_execute_sql": 3,
      bash: 4,
    },
  );
});
