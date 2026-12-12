import { compactCount, median, type ComparisonColumn } from "./dimension-tables.ts";
import { isEfficiencySample, isMeasured } from "./measurement.ts";
import { escapeReportText, renderReportTable } from "./report.ts";
import type { CompactionMetrics, TrialResult } from "./result.ts";

/**
 * A harness's context compaction over its measured attempts that completed or timed out, the same
 * sample overhead uses. Every value covers only the sampled trials that report compaction; `null`
 * means none of them reported it or the value has no observations (no compaction ran, or no model
 * step followed one), never zero.
 */
export interface CompactionSummary {
  readonly trials: number;
  readonly reported: number;
  /** Mean completed compactions per reporting trial. */
  readonly compactionsPerTrial: number | null;
  /** Median input tokens that triggered a completed compaction, over every compaction. */
  readonly triggerTokensMedian: number | null;
  /** Median milliseconds of a completed compaction, over every compaction. */
  readonly latencyMsMedian: number | null;
  /** Cache-read tokens over prompt tokens across the model steps after each compaction. */
  readonly cacheReuse: number | null;
  readonly overflowErrors: number | null;
  readonly failed: number | null;
}

export function summarizeCompaction(trials: readonly TrialResult[]): CompactionSummary {
  const sample = trials.filter(isEfficiencySample);
  const reporting = sample.flatMap((trial) => (trial.compaction ? [trial.compaction] : []));
  const failures = trials
    .filter(isMeasured)
    .flatMap((trial) => (trial.compaction ? [trial.compaction] : []));
  const failureTotal = (read: (entry: (typeof failures)[number]) => number) =>
    failures.length ? failures.reduce((total, entry) => total + read(entry), 0) : null;
  if (!reporting.length) {
    return {
      trials: sample.length,
      reported: 0,
      compactionsPerTrial: null,
      triggerTokensMedian: null,
      latencyMsMedian: null,
      cacheReuse: null,
      overflowErrors: failureTotal((entry) => entry.overflowErrors),
      failed: failureTotal((entry) => entry.failed),
    };
  }
  const sum = (read: (entry: (typeof reporting)[number]) => number) =>
    reporting.reduce((total, entry) => total + read(entry), 0);
  const promptTokens = sum((entry) => entry.postCompaction.inputTokens);
  return {
    trials: sample.length,
    reported: reporting.length,
    compactionsPerTrial: sum((entry) => entry.count) / reporting.length,
    triggerTokensMedian: median(reporting.flatMap((entry) => entry.triggerTokens)),
    latencyMsMedian: median(reporting.flatMap((entry) => entry.latencyMs)),
    cacheReuse:
      sum((entry) => entry.postCompaction.steps) > 0 && promptTokens > 0
        ? sum((entry) => entry.postCompaction.cachedTokens) / promptTokens
        : null,
    overflowErrors: failureTotal((entry) => entry.overflowErrors),
    failed: failureTotal((entry) => entry.failed),
  };
}

const MISSING = "—";

const HEADERS = [
  "Harness",
  "Compactions per trial",
  "Trigger input",
  "Latency",
  "Cache reuse after compaction",
  "Overflow errors",
  "Failed compactions",
];

const NOTES = [
  "Over attempts that completed or timed out and report compaction, from each harness's root session; trigger input and latency are medians over every completed compaction, overflow errors and failed compactions are totals over every measured attempt, crashed ones included. — when no value was reported.",
  "Cache reuse is cache-read tokens over prompt tokens across the 5 model steps after each compaction.",
];

const NOT_TRIGGERED =
  "Compaction did not run in any compared attempt, so the context stayed under the trigger and there are no compaction metrics to compare.";

/** A total over every measured attempt that reports compaction, crashed ones included. */
function measuredTotal(
  trials: readonly TrialResult[],
  read: (metrics: CompactionMetrics) => number,
): number {
  return trials
    .filter(isMeasured)
    .reduce((total, trial) => total + (trial.compaction ? read(trial.compaction) : 0), 0);
}

/** Events the harness skipped as malformed. */
export function countMalformedEvents(trials: readonly TrialResult[]): number {
  return measuredTotal(trials, (metrics) => metrics.malformedEvents ?? 0);
}

const malformedNote = (total: number) =>
  `${total} event${total === 1 ? " was" : "s were"} skipped as malformed, so the compaction counts above may be too low.`;

/**
 * One row per compared column: compactions per trial, the median trigger size and latency, how
 * much of the prompt the cache served right after a compaction, and the overflow and failure
 * totals. Omitted when no column reports compaction, as in results recorded before it existed.
 * When columns report it but none compacted, failed or overflowed, one sentence says so instead of
 * a table of zeros.
 */
export function renderCompactionTable(
  columns: readonly ComparisonColumn[],
  format: "console" | "markdown" = "markdown",
): string | undefined {
  const summaries = columns.map((column) => summarizeCompaction(column.result.trials));
  if (
    summaries.every(
      (summary) =>
        summary.reported === 0 && summary.overflowErrors === null && summary.failed === null,
    )
  )
    return undefined;
  const malformedTotal = columns.reduce(
    (total, column) => total + countMalformedEvents(column.result.trials),
    0,
  );
  const idle = columns.every(
    (column, index) =>
      !summaries[index]!.overflowErrors &&
      !summaries[index]!.failed &&
      measuredTotal(column.result.trials, (metrics) => metrics.count) === 0,
  );
  if (idle && malformedTotal === 0) return NOT_TRIGGERED;
  const rows = columns.map((column, index) => {
    const summary = summaries[index]!;
    const perTrial = summary.compactionsPerTrial;
    return [
      column.label,
      perTrial === null
        ? MISSING
        : Number.isInteger(perTrial)
          ? String(perTrial)
          : perTrial.toFixed(1),
      summary.triggerTokensMedian === null
        ? MISSING
        : compactCount(Math.round(summary.triggerTokensMedian)),
      summary.latencyMsMedian === null
        ? MISSING
        : `${(summary.latencyMsMedian / 1000).toFixed(1)}s`,
      summary.cacheReuse === null ? MISSING : `${(summary.cacheReuse * 100).toFixed(1)}%`,
      summary.overflowErrors === null ? MISSING : String(summary.overflowErrors),
      summary.failed === null ? MISSING : String(summary.failed),
    ];
  });
  const notes = malformedTotal > 0 ? [...NOTES, malformedNote(malformedTotal)] : NOTES;
  if (format === "console")
    return [renderReportTable(HEADERS, rows, "console"), "", ...notes.flatMap((note) => [note, ""])]
      .join("\n")
      .trimEnd();
  const escape = (value: string) => escapeReportText(value, "markdown");
  return [
    `| ${HEADERS.join(" | ")} |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map(([label, ...rest]) => `| \`${escape(label!)}\` | ${rest.join(" | ")} |`),
    "",
    notes.map((note) => `_${note}_`).join("\n\n"),
  ].join("\n");
}
