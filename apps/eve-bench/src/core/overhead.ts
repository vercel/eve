import { compactCount, median, type ComparisonColumn } from "./dimension-tables.ts";
import { isEfficiencySample } from "./measurement.ts";
import { escapeReportText } from "./report.ts";
import type { TrialResult } from "./result.ts";

/**
 * A per-trial value over the sample: the median across tasks of each task's median. `null` unless
 * every sampled trial reported it.
 */
export interface OverheadValue {
  readonly reported: number;
  readonly median: number | null;
}

/**
 * A harness's overhead over its measured attempts that completed or timed out, the same sample
 * latency and token ratios use: a crash is short and cheap, so counting it would flatter the
 * harness. Like the other report metrics, a value the sample only partly reports is withheld.
 */
export interface OverheadSummary {
  readonly trials: number;
  readonly firstStepInputTokens: OverheadValue;
  readonly modelSteps: OverheadValue & { readonly total: number | null };
  readonly toolCalls: OverheadValue & {
    readonly total: number | null;
    readonly byTool: Readonly<Record<string, number>> | null;
  };
}

/** pi-mcp-extension (pi before 1.5.0) hash-truncates longer names to 64 characters, so only these are exact. */
const PI_EXTENSION_UNTRUNCATED_NAME = 56;
/** pi's built-in MCP and fx cut names at 64 characters, so only shorter ones are exact. */
const PI_UNTRUNCATED_NAME = 63;
const FX_UNTRUNCATED_NAME = 63;

/**
 * One name for a task MCP tool across harnesses: `<server>.<tool>`. Recognizes eve's
 * `<server>__<tool>`, OpenCode code mode's `<server>.<tool>`, pi's built-in
 * `mcp__<server>__<tool>` and stored pi-mcp-extension results' `mcp_<server>_<tool>` (both turn
 * characters outside `[A-Za-z0-9_]` into `_`, in the tool name too, so pi keeps that spelling), and
 * fx's `mcp_<server>_<tool>` (the same, but keeping `-`). A name that matches no server, or more
 * than one, stays as it is.
 */
export function canonicalToolName(name: string, servers: readonly string[]): string {
  const sanitize = (value: string) => value.replace(/[^A-Za-z0-9_]/gu, "_");
  const matches = new Set<string>();
  for (const server of servers) {
    const prefixes = [
      `${server}__`,
      `${server}.`,
      ...(name.length <= PI_UNTRUNCATED_NAME ? [`mcp__${sanitize(server)}__`] : []),
      ...(name.length <= PI_EXTENSION_UNTRUNCATED_NAME ? [`mcp_${sanitize(server)}_`] : []),
      ...(name.length <= FX_UNTRUNCATED_NAME
        ? [`mcp_${server.replace(/[^A-Za-z0-9_-]/gu, "_")}_`]
        : []),
    ];
    for (const prefix of prefixes) {
      if (name.length > prefix.length && name.startsWith(prefix))
        matches.add(`${server}.${name.slice(prefix.length)}`);
    }
  }
  return matches.size === 1 ? [...matches][0]! : name;
}

/** Tool calls keyed by `canonicalToolName`, summing names that map to the same tool. */
export function canonicalToolCalls(
  toolCalls: Readonly<Record<string, number>>,
  servers: readonly string[],
): Record<string, number> {
  const canonical = new Map<string, number>();
  for (const [name, count] of Object.entries(toolCalls)) {
    const key = canonicalToolName(name, servers);
    canonical.set(key, (canonical.get(key) ?? 0) + count);
  }
  return Object.fromEntries(canonical);
}

export function summarizeOverhead(trials: readonly TrialResult[]): OverheadSummary {
  const sample = trials.filter(isEfficiencySample);
  // Like task latency: each task's median, then the median across tasks, so a task with more
  // attempts carries no more weight. Totals still sum every sampled trial.
  const summarize = (read: (trial: TrialResult) => number | undefined) => {
    const values = sample.map(read);
    const reported = values.filter((value) => value !== undefined).length;
    if (!sample.length || reported < sample.length) return { reported, median: null, total: null };
    const byTask = new Map<string, number[]>();
    sample.forEach((trial, index) =>
      byTask.set(trial.task, [...(byTask.get(trial.task) ?? []), values[index]!]),
    );
    return {
      reported,
      median: median([...byTask.values()].map((taskValues) => median(taskValues)!)),
      total: (values as number[]).reduce((a, b) => a + b, 0),
    };
  };
  const calls = (trial: TrialResult) => {
    const byName = trial.overhead?.toolCalls;
    return byName ? Object.values(byName).reduce((a, b) => a + b, 0) : undefined;
  };
  const first = summarize((trial) => trial.overhead?.firstStepInputTokens);
  const steps = summarize((trial) => trial.overhead?.modelSteps);
  const toolCalls = summarize(calls);
  let byTool: Record<string, number> | null = null;
  if (toolCalls.total !== null) {
    const totals = new Map<string, number>();
    for (const trial of sample)
      for (const [name, count] of Object.entries(trial.overhead!.toolCalls!))
        totals.set(name, (totals.get(name) ?? 0) + count);
    byTool = Object.fromEntries([...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)));
  }
  return {
    trials: sample.length,
    firstStepInputTokens: { reported: first.reported, median: first.median },
    modelSteps: steps,
    toolCalls: { ...toolCalls, byTool },
  };
}

const MISSING = "—";
const TOP_TOOLS = 3;

/**
 * One row per compared column: medians of first-step input, model steps, and tool calls, plus the
 * most-called tools. Omitted when no column reports overhead, as in results
 * recorded before it existed.
 */
export function renderOverheadTable(columns: readonly ComparisonColumn[]): string | undefined {
  const summaries = columns.map((column) => summarizeOverhead(column.result.trials));
  if (
    summaries.every(
      (summary) =>
        summary.firstStepInputTokens.reported +
          summary.modelSteps.reported +
          summary.toolCalls.reported ===
        0,
    )
  ) {
    return undefined;
  }
  const escape = (value: string) => escapeReportText(value, "markdown");
  const number = (value: number | null) =>
    value === null ? MISSING : Number.isInteger(value) ? String(value) : value.toFixed(1);
  const rows = columns.map((column, index) => {
    const summary = summaries[index]!;
    const tokens = summary.firstStepInputTokens.median;
    const top =
      summary.toolCalls.byTool && Object.entries(summary.toolCalls.byTool).slice(0, TOP_TOOLS);
    return [
      `\`${escape(column.label)}\``,
      tokens === null ? MISSING : compactCount(Math.round(tokens)),
      number(summary.modelSteps.median),
      number(summary.toolCalls.median),
      top === null
        ? MISSING
        : top.length
          ? top.map(([name, count]) => `${escape(name)} ${count}`).join(", ")
          : "none",
    ];
  });
  return [
    "| Harness | First-step input | Model steps | Tool calls | Top tools (total) |",
    "| --- | ---: | ---: | ---: | --- |",
    ...rows.map((row) => `| ${row.join(" | ")} |`),
    "",
    "_Median across tasks of each task's per-trial median, over attempts that completed or timed out, from each harness's root session; first-step input is the prompt before any task history, cache included. — when any of those attempts does not report the value._",
    "",
    "_Tool calls are the tools each harness ran: every call its model made, with a call that ran other tools (OpenCode's code-mode `execute`) counted as the calls it ran; task MCP tools are named `<server>.<tool>`._",
  ].join("\n");
}
