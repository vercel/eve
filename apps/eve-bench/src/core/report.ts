import { finite, median, nonnegative, sum, wholeCount } from "./comparison-statistics.ts";
import { isEfficiencySample, isMeasured } from "./measurement.ts";
import type { JobResult, SessionMetrics } from "./result.ts";

export type ReportFormat = "console" | "json" | "junit";

/** The cell shown for a value that was not measured. */
export const MISSING = "—";

export function formatReport(result: JobResult, format: ReportFormat): string {
  switch (format) {
    case "json":
      return `${JSON.stringify(result, null, 2)}\n`;
    case "junit":
      return junit(result);
    case "console":
      return consoleReport(result);
  }
}

function consoleReport(result: JobResult): string {
  const tasks = aggregateTasks(result);
  const complete = tasks.length > 0 && tasks.every((task) => task.score !== null);
  const score = complete
    ? number(sum(result.trials.map((trial) => trial.reward!)) / result.trials.length)
    : "n/a (incomplete)";
  return [
    escapeReportText(
      `${result.job}  ${result.harness} / ${result.model}  ${result.dataset.name}@${result.dataset.version}`,
      "console",
    ),
    "",
    renderTaskTable(result, "console"),
    "",
    `tasks ${tasks.length}  attempts ${result.trials.length}  resolved ${sum(tasks.map((task) => task.resolved))}  mean reward ${score}`,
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

/**
 * Per-task metrics. Totals and interaction medians need complete attempt coverage (every expected
 * attempt present exactly once); latency counts only efficiency samples.
 */
export function aggregateTasks(result: JobResult): TaskAggregate[] {
  const expected = result.provenance?.execution?.attempts;
  const tasks = [
    ...new Set([
      ...result.trials.map((trial) => trial.task),
      ...Object.keys(result.provenance?.verifiers ?? {}),
    ]),
  ].sort();
  return tasks.map((task) => {
    const trials = result.trials.filter((trial) => trial.task === task);
    const attemptIds = new Set(trials.map((trial) => trial.attempt));
    const missing = expected === undefined ? 0 : Math.max(0, expected - attemptIds.size);
    const coverage =
      trials.length > 0 &&
      missing === 0 &&
      attemptIds.size === trials.length &&
      trials.every(
        (trial) =>
          Number.isSafeInteger(trial.attempt) &&
          trial.attempt > 0 &&
          (expected === undefined || trial.attempt <= expected),
      );
    const incomplete = trials.filter((trial) => !finite(trial.reward)).length + missing;
    const sessionCoverage =
      coverage &&
      trials.every(
        (trial) =>
          Array.isArray(trial.sessionMetrics) &&
          trial.sessionMetrics.length > 0 &&
          trial.sessionMetrics.every(
            (session) =>
              session != null &&
              Array.isArray(session.toolCallsPerTurn) &&
              session.toolCallsPerTurn.every(wholeCount),
          ),
      );
    const sessions = sessionCoverage ? trials.flatMap((trial) => trial.sessionMetrics!) : [];
    const perAttempt = (read: (sessions: readonly SessionMetrics[]) => number) =>
      sessionCoverage ? median(trials.map((trial) => read(trial.sessionMetrics!))) : null;
    const turns = (list: readonly SessionMetrics[]) =>
      sum(list.map((session) => session.toolCallsPerTurn.length));
    const calls = (list: readonly SessionMetrics[]) =>
      sum(list.map((session) => sum(session.toolCallsPerTurn)));
    const callsPerSession = sessions.map((session) => sum(session.toolCallsPerTurn));
    const usageTotal = (key: "inputTokens" | "outputTokens" | "cachedTokens") =>
      coverage && trials.every((trial) => wholeCount(trial.usage?.[key]))
        ? validSum(
            trials.map((trial) => trial.usage![key]),
            wholeCount,
          )
        : null;
    return {
      task,
      attempts: trials.length,
      resolved: trials.filter((trial) => finite(trial.reward) && trial.reward >= 1).length,
      incomplete,
      score:
        coverage && incomplete === 0
          ? sum(trials.map((trial) => trial.reward!)) / trials.length
          : null,
      latencyMs: median(
        trials.flatMap((trial) =>
          isEfficiencySample(trial) && nonnegative(trial.agent.durationMs)
            ? [trial.agent.durationMs]
            : [],
        ),
      ),
      sessionsPerAttempt: perAttempt((list) => list.length),
      turns: median(sessions.map((session) => session.toolCallsPerTurn.length)),
      turnsPerAttempt: perAttempt(turns),
      toolCallsPerSession: callsPerSession.every(wholeCount) ? median(callsPerSession) : null,
      toolCallsPerTurn: sessionCoverage
        ? median(sessions.flatMap((session) => session.toolCallsPerTurn))
        : null,
      toolCallsPerAttempt: perAttempt(calls),
      inputTokens: usageTotal("inputTokens"),
      outputTokens: usageTotal("outputTokens"),
      cachedTokens: usageTotal("cachedTokens"),
      costUsd:
        coverage && trials.every((trial) => nonnegative(trial.usage?.costUsd))
          ? validSum(
              trials.map((trial) => trial.usage!.costUsd!),
              nonnegative,
            )
          : null,
    };
  });
}

export function renderTaskTable(
  result: JobResult,
  format: "console" | "markdown",
  deltas?: readonly TaskDelta[],
): string {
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
  const rows = aggregateTasks(result).map((task) => {
    const comparison = comparisons.get(task.task);
    const incomplete = task.score === null;
    return [
      task.task,
      ...(deltas
        ? [
            number(comparison?.base),
            incomplete ? "n/a (incomplete)" : number(comparison?.candidate),
            incomplete ? MISSING : number(comparison?.delta, true),
          ]
        : []),
      String(task.attempts),
      String(task.resolved),
      String(task.incomplete),
      ...(deltas ? [] : [incomplete ? "n/a (incomplete)" : number(task.score)]),
      ...[
        task.latencyMs,
        task.sessionsPerAttempt,
        task.turnsPerAttempt,
        task.toolCallsPerAttempt,
        task.inputTokens,
      ].map((value) => (value === null ? MISSING : String(value))),
    ];
  });
  return renderReportTable(headers, rows, format);
}

/**
 * A Markdown table of cells used as given: text columns (the first `textColumns`, or exactly the
 * listed indexes) are left-aligned, the rest right-aligned.
 */
export function markdownTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  textColumns: number | readonly number[] = 1,
): string {
  const text = (index: number) =>
    typeof textColumns === "number" ? index < textColumns : textColumns.includes(index);
  return [headers, headers.map((_, index) => (text(index) ? "---" : "---:")), ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

/** A table of escaped cells: Markdown via `markdownTable`, or padded columns for a terminal. */
export function renderReportTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  format: "console" | "markdown",
  textColumns: number | readonly number[] = 1,
): string {
  const [head, ...body] = [headers, ...rows].map((row) =>
    row.map((cell) => escapeReportText(cell, format)),
  );
  if (format === "markdown") return markdownTable(head!, body, textColumns);
  const widths = head!.map((_, index) =>
    Math.max(...[head!, ...body].map((row) => row[index]!.length)),
  );
  return [head!, ...body]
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
  const results: readonly JobResult[] = Array.isArray(input) ? input : [input];
  const multiHarness = new Set(results.map((result) => result.harness)).size > 1;
  const trials = results.flatMap((result) =>
    result.trials.map((trial) => ({ ...trial, harness: result.harness })),
  );
  const localeCount = (n: number) => n.toLocaleString("en-US");
  const measured = (value: number | undefined, render: (n: number) => string) =>
    nonnegative(value) ? render(value) : "unavailable";
  const seconds = (value: number | undefined) =>
    measured(value, (n) => `${(n / 1000).toFixed(2)} s`);
  const dollars = (value: number | undefined) =>
    nonnegative(value) ? `$${value.toFixed(4)}` : MISSING;
  const totalUsage = (key: "inputTokens" | "cachedTokens" | "outputTokens") => {
    const values = trials.map((trial) => trial.usage?.[key]).filter(nonnegative);
    if (values.length === 0) return "unavailable";
    const total = localeCount(sum(values));
    return values.length === trials.length
      ? total
      : `${total} (${values.length}/${trials.length} trials)`;
  };
  const costs = trials.map((trial) => trial.usage?.costUsd);
  const table = markdownTable(
    [
      "Task / attempt",
      "Agent duration",
      "Verifier duration",
      "Trial elapsed",
      "Input tokens",
      "Cache-read tokens",
      "Output tokens",
      "Agent cost (USD)",
    ],
    [
      ...trials.map((trial) => [
        `${multiHarness ? `${escapeReportText(trial.harness, "markdown")} / ` : ""}${escapeReportText(trial.task, "markdown")} / ${trial.attempt}`,
        seconds(trial.agent?.durationMs),
        seconds(trial.verifier?.durationMs),
        seconds(Date.parse(trial.finishedAt) - Date.parse(trial.startedAt)),
        ...(["inputTokens", "cachedTokens", "outputTokens"] as const).map((key) =>
          measured(trial.usage?.[key], localeCount),
        ),
        dollars(trial.usage?.costUsd),
      ]),
      [
        "Total",
        MISSING,
        MISSING,
        MISSING,
        totalUsage("inputTokens"),
        totalUsage("cachedTokens"),
        totalUsage("outputTokens"),
        costs.length > 0 && costs.every(nonnegative) ? dollars(sum(costs)) : MISSING,
      ],
    ],
  );
  const span =
    Math.max(...trials.map((trial) => Date.parse(trial.finishedAt))) -
    Math.min(...trials.map((trial) => Date.parse(trial.startedAt)));
  return [
    "<details>",
    "<summary>Trial performance and usage</summary>",
    "",
    table,
    "",
    `Trial span: ${seconds(span)} (first trial start to last trial finish; trials may overlap).`,
    "",
    "Usage and cost cover agent model calls only, excluding grading and calibration. Input tokens count every prompt token, including cache reads and writes; cache-read tokens are a subset of input tokens. Output tokens include reasoning. Tokens are summed across calls. Trial elapsed includes setup and verification. Trial span excludes preparation before the first trial. Missing metrics are unavailable; token totals sum the measured trials and state the coverage when some are missing. Cost shows — when the harness reports no cost, and the cost total shows — unless every trial reported one.",
    "",
    "</details>",
  ].join("\n");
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

/** `185K↑ 8K↓`-style compaction shared with the live progress view. */
export function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

/** `54s` under a minute, otherwise `5m08s`. */
export function compactDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function validSum(values: readonly number[], valid: (total: number) => boolean): number | null {
  const total = sum(values);
  return valid(total) ? total : null;
}

function number(value: number | null | undefined, signed = false): string {
  if (!finite(value)) return MISSING;
  return `${signed && value > 0 ? "+" : ""}${value.toFixed(3)}`;
}

function junit(result: JobResult): string {
  const failures = result.trials.filter((trial) => (trial.reward ?? 0) < 1).length;
  const cases = result.trials.map((trial) => {
    const time = ((trial.agent.durationMs + trial.verifier.durationMs) / 1000).toFixed(3);
    const name = xml(`${trial.task} #${trial.attempt}`);
    if ((trial.reward ?? 0) >= 1) return `    <testcase name="${name}" time="${time}"/>`;
    const detail =
      trial.error ??
      `reward ${trial.reward ?? "none"}; agent ${trial.agent.status}; verifier ${trial.verifier.status}`;
    const message = xml(isMeasured(trial) ? detail : `unmeasured (not scored): ${detail}`);
    return `    <testcase name="${name}" time="${time}">\n      <failure message="${message}"/>\n    </testcase>`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites>`,
    `  <testsuite name="${xml(result.job)}" tests="${result.trials.length}" failures="${failures}">`,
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
  const meanReward = (result: JobResult, task: string) => {
    const trials = result.trials.filter((trial) => trial.task === task);
    if (!trials.length) return null;
    return trials.every((trial) => finite(trial.reward))
      ? sum(trials.map((trial) => trial.reward!)) / trials.length
      : null;
  };
  const tasks = [...new Set([...base.trials, ...candidate.trials].map((trial) => trial.task))];
  return tasks.sort().map((task) => {
    const b = meanReward(base, task);
    const c = meanReward(candidate, task);
    return { task, base: b, candidate: c, delta: b === null || c === null ? null : c - b };
  });
}

export function formatDiff(deltas: readonly TaskDelta[]): string {
  const fixed = (value: number | null) =>
    value === null ? "   -  " : value.toFixed(3).padStart(6);
  const lines = deltas.map((row) => {
    const delta =
      row.delta === null || row.delta === 0
        ? ""
        : `${row.delta > 0 ? "+" : ""}${row.delta.toFixed(3)}`;
    return `${row.task.padEnd(44)} ${fixed(row.base)} -> ${fixed(row.candidate)}  ${delta}`.trimEnd();
  });
  const changed = deltas.filter((row) => row.delta !== null && row.delta !== 0);
  const net = sum(changed.map((row) => row.delta!));
  lines.push("", `${changed.length} task(s) changed, net ${net >= 0 ? "+" : ""}${net.toFixed(3)}`);
  return `${lines.join("\n")}\n`;
}

function xml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}
