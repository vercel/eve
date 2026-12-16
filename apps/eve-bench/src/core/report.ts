import { isEfficiencySample, isMeasured } from "./measurement.ts";
import type { JobResult, TrialResult } from "./result.ts";

export type ReportFormat = "console" | "json" | "junit";

export function formatReport(result: JobResult, format: ReportFormat): string {
  switch (format) {
    case "json":
      return `${JSON.stringify(result, null, 2)}\n`;
    case "junit":
      return junit(result);
    case "console":
      return console_(result);
  }
}

function console_(result: JobResult): string {
  const tasks = aggregateTasks(result);
  const complete = tasks.length > 0 && tasks.every((task) => task.score !== null);
  const score = complete
    ? number(result.trials.reduce((sum, trial) => sum + trial.reward!, 0) / result.trials.length)
    : "n/a (incomplete)";
  return [
    escapeReportText(
      `${result.job}  ${result.harness} / ${result.model}  ${result.dataset.name}@${result.dataset.version}`,
      "console",
    ),
    "",
    renderTaskTable(result, "console"),
    "",
    `tasks ${tasks.length}  attempts ${result.trials.length}  resolved ${tasks.reduce((sum, task) => sum + task.resolved, 0)}  mean reward ${score}`,
    "",
  ].join("\n");
}

export interface TaskAggregate {
  readonly task: string;
  readonly attempts: number;
  readonly resolved: number;
  readonly incomplete: number;
  readonly score: number | null;
  readonly latencyMs: number | null;
  readonly sessionsPerAttempt: number | null;
  readonly turns: number | null;
  readonly turnsPerAttempt: number | null;
  readonly toolCallsPerSession: number | null;
  readonly toolCallsPerTurn: number | null;
  readonly toolCallsPerAttempt: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedTokens: number | null;
  readonly costUsd: number | null;
}

export function aggregateTasks(result: JobResult): TaskAggregate[] {
  const groups = groupByTask(result.trials);
  const tasks = [
    ...new Set([...groups.keys(), ...Object.keys(result.provenance?.verifiers ?? {})]),
  ].sort();
  const expectedAttempts = result.provenance?.execution?.attempts;
  return tasks.map((task) => {
    const trials = groups.get(task) ?? [];
    const attemptIds = new Set(trials.map((trial) => trial.attempt));
    const missing =
      expectedAttempts === undefined ? 0 : Math.max(0, expectedAttempts - attemptIds.size);
    const coverage =
      trials.length > 0 &&
      missing === 0 &&
      attemptIds.size === trials.length &&
      trials.every(
        (trial) =>
          Number.isSafeInteger(trial.attempt) &&
          trial.attempt > 0 &&
          (expectedAttempts === undefined || trial.attempt <= expectedAttempts),
      );
    const rewards = trials.map((trial) => trial.reward);
    const incomplete = rewards.filter((reward) => !finite(reward)).length + missing;
    // A crash or refusal is fast, so latency counts only measured runs that completed or timed out.
    const durations = trials.flatMap((trial) =>
      isEfficiencySample(trial) && nonnegative(trial.agent.durationMs)
        ? [trial.agent.durationMs]
        : [],
    );
    const sessions = trials.flatMap((trial) => trial.sessionMetrics ?? []);
    const sessionCoverage =
      coverage &&
      trials.every(
        (trial) =>
          Array.isArray(trial.sessionMetrics) &&
          trial.sessionMetrics.length > 0 &&
          Array.from(trial.sessionMetrics).every(
            (session) =>
              session != null &&
              Array.isArray(session.toolCallsPerTurn) &&
              Array.from(session.toolCallsPerTurn).every(count),
          ),
      );
    const turns = sessionCoverage ? sessions.map((session) => session.toolCallsPerTurn.length) : [];
    const calls = sessionCoverage
      ? sessions.map((session) => session.toolCallsPerTurn.reduce((sum, value) => sum + value, 0))
      : [];
    const interactionTotals = sessionCoverage
      ? trials.map((trial) => ({
          sessions: trial.sessionMetrics!.length,
          turns: trial.sessionMetrics!.reduce(
            (sum, session) => sum + session.toolCallsPerTurn.length,
            0,
          ),
          toolCalls: trial.sessionMetrics!.reduce(
            (sum, session) =>
              sum + session.toolCallsPerTurn.reduce((calls, value) => calls + value, 0),
            0,
          ),
        }))
      : [];
    const usageTotal = (key: "inputTokens" | "outputTokens" | "cachedTokens") =>
      coverage && trials.every((trial) => count(trial.usage?.[key]))
        ? safeCountSum(trials.map((trial) => trial.usage![key]))
        : null;
    const costUsd =
      coverage && trials.every((trial) => nonnegative(trial.usage?.costUsd))
        ? safeFiniteSum(trials.map((trial) => trial.usage!.costUsd!))
        : null;
    return {
      task,
      attempts: trials.length,
      resolved: rewards.filter((reward) => finite(reward) && reward >= 1).length,
      incomplete,
      score:
        coverage && incomplete === 0
          ? rewards.reduce<number>((sum, reward) => sum + reward!, 0) / trials.length
          : null,
      latencyMs: median(durations),
      sessionsPerAttempt: sessionCoverage
        ? median(interactionTotals.map((value) => value.sessions))
        : null,
      turns: median(turns),
      turnsPerAttempt: sessionCoverage
        ? median(interactionTotals.map((value) => value.turns))
        : null,
      toolCallsPerSession: calls.every(count) ? median(calls) : null,
      toolCallsPerTurn: sessionCoverage
        ? median(sessions.flatMap((session) => session.toolCallsPerTurn))
        : null,
      toolCallsPerAttempt: sessionCoverage
        ? median(interactionTotals.map((value) => value.toolCalls))
        : null,
      inputTokens: usageTotal("inputTokens"),
      outputTokens: usageTotal("outputTokens"),
      cachedTokens: usageTotal("cachedTokens"),
      costUsd,
    };
  });
}

export function renderTaskTable(
  result: JobResult,
  format: "console" | "markdown",
  deltas?: readonly TaskDelta[],
): string {
  const tasks = aggregateTasks(result);
  const comparisons = new Map(deltas?.map((row) => [row.task, row]));
  const headers = [
    "Task",
    ...(deltas ? ["Baseline", "Candidate", "Delta"] : []),
    "Attempts",
    "Resolved",
    "Incomplete",
    ...(deltas ? [] : ["Mean reward"]),
    "Latency (median ms)",
    "Sessions/attempt (median)",
    "Turns/attempt (median)",
    "Tool calls/attempt (median)",
    "Input tokens (total)",
  ];
  const rows = tasks.map((task) => {
    const comparison = comparisons.get(task.task);
    return [
      task.task,
      ...(deltas
        ? [
            number(comparison?.base),
            task.score === null ? "n/a (incomplete)" : number(comparison?.candidate),
            task.score === null ? "—" : number(comparison?.delta, true),
          ]
        : []),
      String(task.attempts),
      String(task.resolved),
      String(task.incomplete),
      ...(deltas ? [] : [task.score === null ? "n/a (incomplete)" : number(task.score)]),
      ...[
        task.latencyMs,
        task.sessionsPerAttempt,
        task.turnsPerAttempt,
        task.toolCallsPerAttempt,
        task.inputTokens,
      ].map((value) => (value === null ? "—" : String(value))),
    ];
  });
  return renderReportTable(headers, rows, format);
}

/**
 * Text columns are left-aligned in Markdown and the rest, which hold numbers, right-aligned: the first
 * `textColumns` columns, or exactly the listed column indexes.
 */
export function renderReportTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  format: "console" | "markdown",
  textColumns: number | readonly number[] = 1,
): string {
  const cells = [headers, ...rows].map((row) => row.map((cell) => escapeReportText(cell, format)));
  const text = (index: number) =>
    typeof textColumns === "number" ? index < textColumns : textColumns.includes(index);
  if (format === "markdown") {
    return [cells[0]!, headers.map((_, index) => (text(index) ? "---" : "---:")), ...cells.slice(1)]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n");
  }
  const widths = headers.map((_, index) =>
    cells.reduce((width, row) => Math.max(width, row[index]!.length), 0),
  );
  return cells
    .map((row) =>
      row
        .map((cell, index) => cell.padEnd(widths[index]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** Trial rows for one result, or for several results run together (rows then carry the harness). */
export function renderPerformanceDetails(input: JobResult | readonly JobResult[]): string {
  const results = Array.isArray(input) ? (input as readonly JobResult[]) : [input as JobResult];
  const multiHarness = new Set(results.map((result) => result.harness)).size > 1;
  const trials = results.flatMap((result) =>
    result.trials.map((trial) => ({ ...trial, harness: result.harness })),
  );
  const format = (value: number | undefined, render: (n: number) => string) =>
    nonnegative(value) ? render(value) : "unavailable";
  const tokens = (value: number | undefined) => format(value, (n) => n.toLocaleString("en-US"));
  const seconds = (value: number | undefined) => format(value, (n) => `${(n / 1000).toFixed(2)} s`);
  // Harnesses without real cost report none, so absent cost is structural: show — and never
  // total a subset, which would read as the run's spend.
  const dollars = (value: number | undefined) =>
    nonnegative(value) ? `$${value.toFixed(4)}` : "—";
  // Token totals sum what was measured and say how many trials contributed; one missing
  // trial must not blank the whole row, and a partial total must not read as complete.
  const totalUsage = (
    key: keyof NonNullable<TrialResult["usage"]>,
    render: (n: number) => string,
  ) => {
    const values = trials.map((trial) => trial.usage?.[key]).filter(nonnegative);
    if (values.length === 0) return "unavailable";
    const total = render(values.reduce((sum, n) => sum + n, 0));
    return values.length === trials.length
      ? total
      : `${total} (${values.length}/${trials.length} trials)`;
  };
  const rows = [
    "<details>",
    "<summary>Trial performance and usage</summary>",
    "",
    "| Task / attempt | Agent duration | Verifier duration | Trial elapsed | Input tokens | Cache-read tokens | Output tokens | Agent cost (USD) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const trial of trials) {
    rows.push(
      `| ${multiHarness ? `${escapeReportText(trial.harness, "markdown")} / ` : ""}${escapeReportText(trial.task, "markdown")} / ${trial.attempt} | ${seconds(trial.agent?.durationMs)} | ${seconds(trial.verifier?.durationMs)} | ${seconds(Date.parse(trial.finishedAt) - Date.parse(trial.startedAt))} | ${tokens(trial.usage?.inputTokens)} | ${tokens(trial.usage?.cachedTokens)} | ${tokens(trial.usage?.outputTokens)} | ${dollars(trial.usage?.costUsd)} |`,
    );
  }
  const count = (n: number) => n.toLocaleString("en-US");
  const costs = trials.map((trial) => trial.usage?.costUsd);
  const totalCost =
    costs.length > 0 && costs.every(nonnegative)
      ? dollars(costs.reduce((sum, n) => sum + n, 0))
      : "—";
  rows.push(
    `| Total | — | — | — | ${totalUsage("inputTokens", count)} | ${totalUsage("cachedTokens", count)} | ${totalUsage("outputTokens", count)} | ${totalCost} |`,
  );
  const starts = trials.map((trial) => Date.parse(trial.startedAt));
  const finishes = trials.map((trial) => Date.parse(trial.finishedAt));
  rows.push(
    "",
    `Trial span: ${seconds(Math.max(...finishes) - Math.min(...starts))} (first trial start to last trial finish; trials may overlap).`,
    "",
    "Usage and cost cover agent model calls only, excluding grading and calibration. Input tokens count every prompt token, including cache reads and writes; cache-read tokens are a subset of input tokens. Output tokens include reasoning. Tokens are summed across calls. Trial elapsed includes setup and verification. Trial span excludes preparation before the first trial. Missing metrics are unavailable; token totals sum the measured trials and state the coverage when some are missing. Cost shows — when the harness reports no cost, and the cost total shows — unless every trial reported one.",
    "",
    "</details>",
  );
  return rows.join("\n");
}

export function escapeReportText(value: string, format: "console" | "markdown"): string {
  const text = value.replaceAll(
    // oxlint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  if (format === "console") return text;
  return text
    .replaceAll(/([\\`*_{}[\]|~])/gu, "\\$1")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonnegative(value: unknown): value is number {
  return finite(value) && value >= 0;
}

function count(value: unknown): value is number {
  return nonnegative(value) && Number.isSafeInteger(value);
}

function safeCountSum(values: readonly number[]): number | null {
  const total = values.reduce((sum, value) => sum + value, 0);
  return count(total) ? total : null;
}

function safeFiniteSum(values: readonly number[]): number | null {
  const total = values.reduce((sum, value) => sum + value, 0);
  return nonnegative(total) ? total : null;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : sorted[middle - 1]! / 2 + sorted[middle]! / 2;
}

function number(value: number | null | undefined, signed = false): string {
  if (!finite(value)) return "—";
  return `${signed && value > 0 ? "+" : ""}${value.toFixed(3)}`;
}

function junit(result: JobResult): string {
  const failures = result.trials.filter((trial) => (trial.reward ?? 0) < 1).length;
  const cases = result.trials.map((trial) => {
    const time = ((trial.agent.durationMs + trial.verifier.durationMs) / 1000).toFixed(3);
    const name = escape(`${trial.task} #${trial.attempt}`);
    if ((trial.reward ?? 0) >= 1) return `    <testcase name="${name}" time="${time}"/>`;
    const detail =
      trial.error ??
      `reward ${trial.reward ?? "none"}; agent ${trial.agent.status}; verifier ${trial.verifier.status}`;
    const message = escape(isMeasured(trial) ? detail : `unmeasured (not scored): ${detail}`);
    return `    <testcase name="${name}" time="${time}">\n      <failure message="${message}"/>\n    </testcase>`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites>`,
    `  <testsuite name="${escape(result.job)}" tests="${result.trials.length}" failures="${failures}">`,
    ...cases,
    `  </testsuite>`,
    `</testsuites>`,
    "",
  ].join("\n");
}

export interface TaskDelta {
  readonly task: string;
  readonly base: number | null;
  readonly candidate: number | null;
  readonly delta: number | null;
}

export function diffJobs(base: JobResult, candidate: JobResult): TaskDelta[] {
  const baseMeans = meanByTask(base.trials);
  const candidateMeans = meanByTask(candidate.trials);
  const tasks = [...new Set([...baseMeans.keys(), ...candidateMeans.keys()])].sort();
  return tasks.map((task) => {
    const b = baseMeans.get(task) ?? null;
    const c = candidateMeans.get(task) ?? null;
    return { task, base: b, candidate: c, delta: b === null || c === null ? null : c - b };
  });
}

export function formatDiff(deltas: readonly TaskDelta[]): string {
  const lines = deltas.map((row) => {
    const fmt = (value: number | null) =>
      value === null ? "   -  " : value.toFixed(3).padStart(6);
    const delta =
      row.delta === null
        ? ""
        : row.delta === 0
          ? ""
          : row.delta > 0
            ? `+${row.delta.toFixed(3)}`
            : row.delta.toFixed(3);
    return `${row.task.padEnd(44)} ${fmt(row.base)} -> ${fmt(row.candidate)}  ${delta}`.trimEnd();
  });
  const changed = deltas.filter((row) => row.delta !== null && row.delta !== 0);
  const net = changed.reduce((sum, row) => sum + (row.delta ?? 0), 0);
  lines.push("", `${changed.length} task(s) changed, net ${net >= 0 ? "+" : ""}${net.toFixed(3)}`);
  return `${lines.join("\n")}\n`;
}

function groupByTask(trials: readonly TrialResult[]): Map<string, TrialResult[]> {
  const groups = new Map<string, TrialResult[]>();
  for (const trial of trials) {
    const list = groups.get(trial.task) ?? [];
    list.push(trial);
    groups.set(trial.task, list);
  }
  return groups;
}

function meanByTask(trials: readonly TrialResult[]): Map<string, number | null> {
  const means = new Map<string, number | null>();
  for (const [task, group] of groupByTask(trials)) {
    means.set(
      task,
      group.every((trial) => finite(trial.reward))
        ? group.reduce((sum, trial) => sum + trial.reward!, 0) / group.length
        : null,
    );
  }
  return means;
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}
