import { isEfficiencySample, isMeasured } from "./measurement.ts";
import { escapeReportText } from "./report.ts";
import type { JobResult } from "./result.ts";

/** One column of the per-dimension comparison: the tested revision, a stored baseline, a store reference, or another live harness. */
export interface ComparisonColumn {
  readonly label: string;
  readonly result: JobResult;
  /**
   * Defaults to `live`. Only `current` and `live` columns, the ones this run measured, are ranked;
   * `current` is marked and wins ties. A `baseline` (the same harness from an earlier run) is
   * compared only with its own live column, and a `store` reference from an earlier run is shown
   * per task.
   */
  readonly role?: "current" | "baseline" | "store" | "live";
}

export type Dimension = "resolved" | "latency" | "tokens";

/** Per-direction token totals; ranked by their sum, compared per direction. */
export interface TokenTotals {
  readonly input: number;
  readonly output: number;
}

export interface RankedColumn {
  readonly column: ComparisonColumn;
  /** Statistical tier: 1 = top tier; exact and statistically indistinguishable rows share a position. */
  readonly position: number;
  readonly score: string;
  /** Δ cell: how far this row is from the leading row, `±0` for the leading row and ties. */
  readonly delta: string;
  /** The reference row every Δ is measured against: first row in tier 1, exact ties going to current. */
  readonly winner: boolean;
  /** 95% paired confidence interval of Δ over tasks; absent for the reference row or under five shared tasks. */
  readonly interval?: string;
  /** The interval includes zero: this run cannot tell the row apart from the leading row. */
  readonly tie: boolean;
  /** Correctness only, with `passK`: the chance at least one of k attempts at a task passes, averaged over tasks. */
  readonly passAt?: number;
  /** Correctness only, with `passK`: the chance all k attempts at a task pass, averaged over tasks. */
  readonly passHat?: number;
}

/** A live column against its own stored baseline, paired over the tasks both measured. */
export interface BaselineComparison {
  readonly column: ComparisonColumn;
  readonly baseline: ComparisonColumn;
  /** The live column's score over the pair's shared sample, which can differ from its ranking score. */
  readonly score: string;
  readonly baselineScore: string;
  /** The live column minus its baseline, in the dimension's units. */
  readonly delta: string;
  /** 95% paired confidence interval of Δ over tasks; absent under five shared tasks. */
  readonly interval?: string;
  /** The interval includes zero: this run cannot tell the column apart from its baseline. */
  readonly tie: boolean;
}

export interface DimensionRanking {
  readonly dimension: Dimension;
  readonly title: string;
  /** The winner first, then the rest by position (ties: current first); only this run's columns with a value. */
  readonly rows: RankedColumn[];
  /** Each ranked column with a stored baseline, compared with that baseline alone; never ranked. */
  readonly baselines: BaselineComparison[];
  /** Fairness notes: common-task coverage and columns that report nothing for this dimension. */
  readonly notes: string[];
  /**
   * Tasks every reporting column completed, out of all tasks; latency and tokens use only these.
   * Correctness: tasks with at least one attempt every ranked column measured.
   */
  readonly commonTasks: number;
  readonly totalTasks: number;
  /** Correctness only: the k every row's `passHat` uses, the fewest attempts any task has; absent below 2. */
  readonly passK?: number;
}

const MISSING = "—";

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

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

function allTasks(columns: readonly ComparisonColumn[]): string[] {
  return [
    ...new Set(columns.flatMap((column) => column.result.trials.map((trial) => trial.task))),
  ].sort();
}

function trialsOf(column: ComparisonColumn, task: string) {
  return column.result.trials.filter((trial) => trial.task === task);
}

const measured = isMeasured;
const clampReward = (value: number | null) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
const hasPartialCredit = (columns: readonly ComparisonColumn[]) =>
  columns.some((column) =>
    column.result.trials.some((trial) => measured(trial) && trial.reward! > 0 && trial.reward! < 1),
  );

/**
 * Median agent duration for one task, or null unless every attempt completed or timed out: a
 * refused or crashed attempt is fast, so counting it would reward failure. A crash still scores 0
 * for correctness.
 */
function taskLatency(column: ComparisonColumn, task: string): number | null {
  const trials = trialsOf(column, task);
  if (!trials.length || !trials.every(isEfficiencySample)) return null;
  return median(trials.map((trial) => trial.agent.durationMs).filter(finite));
}

/** Number of runs pooled into this column (`1` for a single run). */
function pooledRunCount(column: ComparisonColumn): number {
  const runs = column.result.provenance?.pooledRuns?.length ?? 0;
  return runs > 1 ? runs : 1;
}

/** Input and output tokens for one task (per single-run equivalent when pooled), or null unless every attempt completed or timed out with usage. */
function taskTokenTotals(column: ComparisonColumn, task: string): TokenTotals | null {
  const trials = trialsOf(column, task);
  if (!trials.length || !trials.every(isEfficiencySample)) return null;
  if (
    !trials.every((trial) => finite(trial.usage?.inputTokens) && finite(trial.usage?.outputTokens))
  )
    return null;
  const runs = pooledRunCount(column);
  return {
    input: sum(trials.map((trial) => trial.usage!.inputTokens)) / runs,
    output: sum(trials.map((trial) => trial.usage!.outputTokens)) / runs,
  };
}

function taskTokens(column: ComparisonColumn, task: string): number | null {
  const totals = taskTokenTotals(column, task);
  return totals === null ? null : totals.input + totals.output;
}

/** The key commonMeasuredAttempts uses for one (task, attempt). */
export const attemptKey = (trial: { readonly task: string; readonly attempt: number }) =>
  `${trial.task}\0${trial.attempt}`;

/**
 * The task attempts every column measured, so correctness compares each column on the same
 * sample: a gap in one column removes that attempt from all of them instead of letting a harness
 * be ranked on easier or fewer attempts. Columns that measured nothing are left out of the
 * intersection (they have no row to rank).
 */
export function commonMeasuredAttempts(columns: readonly ComparisonColumn[]): ReadonlySet<string> {
  const sets = columns
    .map((column) => new Set(column.result.trials.filter(measured).map(attemptKey)))
    .filter((keys) => keys.size > 0);
  if (!sets.length) return new Set();
  return new Set([...sets[0]!].filter((key) => sets.every((keys) => keys.has(key))));
}

const taskOfKey = (key: string) => key.slice(0, key.lastIndexOf("\0"));

function allAttempts(columns: readonly ComparisonColumn[]): ReadonlySet<string> {
  return new Set(columns.flatMap((column) => column.result.trials.map(attemptKey)));
}

/** Measured trials restricted to `common`: an unmeasured attempt is a gap, never a zero. */
function comparedTrials(
  trials: readonly JobResult["trials"][number][],
  common: ReadonlySet<string>,
) {
  return trials.filter((trial) => measured(trial) && common.has(attemptKey(trial)));
}

/** Resolved and clamped reward sum over the measured attempts in `common` only. */
function resolvedCount(
  column: ComparisonColumn,
  common: ReadonlySet<string>,
): { resolved: number; rewardSum: number; attempts: number } {
  const trials = comparedTrials(column.result.trials, common);
  return {
    resolved: trials.filter((trial) => trial.reward! >= 1).length,
    rewardSum: sum(trials.map((trial) => clampReward(trial.reward))),
    attempts: trials.length,
  };
}

/**
 * Only columns this run measured take positions. Same-version harnesses swing by several tasks
 * between runs, so a stored result ranked beside this run's harnesses would mostly measure which
 * day it was recorded on.
 */
const ranked = (column: ComparisonColumn) =>
  column.role === undefined || column.role === "current" || column.role === "live";

const percent = (resolved: number, attempts: number) => Math.round((resolved / attempts) * 100);
const code = (label: string) => `\`${escapeReportText(label, "markdown")}\``;

/** `-10%` (that many fewer resolved than the winner), `±0` for the winner and ties. */
export function formatPercentDelta(points: number): string {
  return points === 0 ? "±0" : `${points > 0 ? "+" : "-"}${Math.abs(points)}%`;
}

/** `+1m02s` (that much slower than the winner), `±0` for the winner and ties. */
export function formatDurationDelta(ms: number): string {
  // Rounds the magnitude so a half-second ties the same way whichever side is ahead.
  const seconds = Math.sign(ms) * Math.round(Math.abs(ms) / 1000);
  return seconds === 0
    ? "±0"
    : `${seconds > 0 ? "+" : "-"}${compactDuration(Math.abs(seconds) * 1000)}`;
}

const signedCount = (value: number) => {
  const rounded = Math.round(value);
  return rounded === 0 ? "±0" : `${rounded > 0 ? "+" : "-"}${compactCount(Math.abs(rounded))}`;
};

/** `+1.3M↑ +111K↓` (that many more tokens than the winner per direction), `±0` when both are equal. */
export function formatTokenDelta(input: number, output: number): string {
  if (input === 0 && output === 0) return "±0";
  return `${signedCount(input)}↑ ${signedCount(output)}↓`;
}

function choose(n: number, r: number): number {
  if (r < 0 || r > n) return 0;
  let value = 1;
  for (let i = 0; i < r; i++) value = (value * (n - i)) / (i + 1);
  return value;
}

/**
 * Probability that all `k` of `n` attempts pass when `c` did, averaged per task: τ-bench's
 * unbiased pass^k estimator, C(c, k) / C(n, k).
 */
export function passHatK(
  counts: readonly { resolved: number; attempts: number }[],
  k: number,
): number {
  return (
    sum(
      counts.map(({ resolved, attempts }) =>
        resolved < k ? 0 : choose(resolved, k) / choose(attempts, k),
      ),
    ) / counts.length
  );
}

/**
 * Probability that at least one of `k` of `n` attempts passes when `c` did, averaged per task:
 * the unbiased pass@k estimator, 1 − C(n − c, k) / C(n, k).
 */
export function passAtK(
  counts: readonly { resolved: number; attempts: number }[],
  k: number,
): number {
  return (
    sum(
      counts.map(({ resolved, attempts }) => {
        const failed = attempts - resolved;
        return failed < k ? 1 : 1 - choose(failed, k) / choose(attempts, k);
      }),
    ) / counts.length
  );
}

/** Below this, task-level intervals are too erratic to read. */
const MIN_INTERVAL_TASKS = 5;

/** Two-sided 95% Student's t critical values t_{0.975, df} for df = 1..30 (exact NIST tables). */
const STUDENT_T_975: readonly number[] = [
  0, 12.7062, 4.3027, 3.1824, 2.7764, 2.5706, 2.4469, 2.3646, 2.306, 2.2622, 2.2281, 2.201, 2.1788,
  2.1604, 2.1448, 2.1314, 2.1199, 2.1098, 2.1009, 2.093, 2.086, 2.0796, 2.0739, 2.0687, 2.0639,
  2.0595, 2.0555, 2.0518, 2.0484, 2.0452, 2.0423,
];

/** Two-sided 95% Student's t critical value for `df >= 1`; Cornish-Fisher expansion above 30. */
export function studentT975(df: number): number {
  if (df <= 30) return STUDENT_T_975[Math.max(1, Math.round(df))]!;
  const z = 1.959963984540054;
  return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df * df);
}

/**
 * Exact 1-based lower order statistic k into the M(M+1)/2 sorted Walsh averages for a two-sided
 * 95% Wilcoxon signed-rank confidence interval, for M = 6..20. Above 20 uses the normal
 * approximation.
 */
const WILCOXON_95_K: Readonly<Record<number, number>> = {
  6: 1,
  7: 3,
  8: 4,
  9: 6,
  10: 9,
  11: 11,
  12: 14,
  13: 18,
  14: 22,
  15: 26,
  16: 30,
  17: 35,
  18: 41,
  19: 47,
  20: 53,
};

export interface PairedTIntervalOptions {
  /** Multiplier applied to the mean per-task difference (1 for rates/averages, M for totals). */
  readonly scale?: number;
  /** Lower bound on the squared SE of the mean difference (e.g. Jeffreys within-task binomial variance). */
  readonly minVariance?: number;
  /** Optional [min, max] clamp (e.g. [-1, 1] for resolve-rate differences). */
  readonly clamp?: readonly [number, number];
}

/**
 * Two-sided 95% paired Student-t confidence interval over shared tasks (`row - winner`).
 *
 * Uses the task as the sampling unit (clustered SE = s_d / sqrt(M)) with exact finite-sample
 * t_{0.975, M-1} quantiles, avoiding the ~25% small-sample false-positive rate of naive
 * percentile bootstrapping when several tasks tie at zero. An optional `minVariance` floor
 * prevents zero-width intervals when few tasks happen to share identical observed differences.
 */
export function pairedTInterval(
  row: ReadonlyMap<string, number>,
  winner: ReadonlyMap<string, number>,
  options: PairedTIntervalOptions = {},
): readonly [number, number] | null {
  const tasks = [...row.keys()].filter((task) => winner.has(task)).sort();
  const m = tasks.length;
  if (m < MIN_INTERVAL_TASKS) return null;
  const diffs = tasks.map((task) => row.get(task)! - winner.get(task)!);
  const meanDiff = sum(diffs) / m;
  const sampleVar = sum(diffs.map((d) => (d - meanDiff) ** 2)) / (m - 1);
  const seMean = Math.sqrt(Math.max(sampleVar / m, options.minVariance ?? 0));
  const scale = options.scale ?? 1;
  const half = studentT975(m - 1) * seMean * scale;
  const center = meanDiff * scale;
  const low = options.clamp ? Math.max(options.clamp[0], center - half) : center - half;
  const high = options.clamp ? Math.min(options.clamp[1], center + half) : center + half;
  return [low, high];
}

/**
 * Paired 95% interval for resolve-rate differences: clustered paired t-interval over tasks with a
 * Jeffreys-smoothed within-task binomial variance floor so boundary tasks (`0/n`, `n/n`) and
 * identical task diffs never claim zero uncertainty.
 */
export function pairedResolveInterval(
  row: ReadonlyMap<
    string,
    { readonly resolved: number; readonly attempts: number; readonly rewardSum?: number }
  >,
  winner: ReadonlyMap<
    string,
    { readonly resolved: number; readonly attempts: number; readonly rewardSum?: number }
  >,
): readonly [number, number] | null {
  const tasks = [...row.keys()].filter((task) => winner.has(task)).sort();
  const m = tasks.length;
  if (m < MIN_INTERVAL_TASKS) return null;
  const rowRates = new Map<string, number>();
  const winnerRates = new Map<string, number>();
  let withinVar = 0;
  for (const task of tasks) {
    const a = row.get(task)!;
    const b = winner.get(task)!;
    const aScore = a.rewardSum ?? a.resolved;
    const bScore = b.rewardSum ?? b.resolved;
    rowRates.set(task, aScore / a.attempts);
    winnerRates.set(task, bScore / b.attempts);
    const pa = (aScore + 0.5) / (a.attempts + 1);
    const pb = (bScore + 0.5) / (b.attempts + 1);
    withinVar += (pa * (1 - pa)) / a.attempts + (pb * (1 - pb)) / b.attempts;
  }
  return pairedTInterval(rowRates, winnerRates, {
    minVariance: withinVar / (m * m),
    clamp: [-1, 1],
  });
}

/**
 * Nonparametric 95% paired Wilcoxon signed-rank (Walsh-average) interval over shared tasks,
 * immune to single-task latency outliers; falls back to paired t at M = 5 where exact Wilcoxon
 * has minimum two-sided p = 0.0625.
 */
export function pairedWilcoxonInterval(
  row: ReadonlyMap<string, number>,
  winner: ReadonlyMap<string, number>,
): readonly [number, number] | null {
  const tasks = [...row.keys()].filter((task) => winner.has(task)).sort();
  const m = tasks.length;
  if (m < MIN_INTERVAL_TASKS) return null;
  if (m === 5) return pairedTInterval(row, winner);
  const diffs = tasks.map((task) => row.get(task)! - winner.get(task)!);
  const walsh: number[] = [];
  for (let i = 0; i < m; i++) {
    for (let j = i; j < m; j++) walsh.push((diffs[i]! + diffs[j]!) / 2);
  }
  walsh.sort((a, b) => a - b);
  const k =
    WILCOXON_95_K[m] ??
    Math.max(
      1,
      Math.floor(
        (m * (m + 1)) / 4 - 1.959963984540054 * Math.sqrt((m * (m + 1) * (2 * m + 1)) / 24) + 0.5,
      ),
    );
  return [walsh[k - 1]!, walsh[walsh.length - k]!];
}

/**
 * Backwards-compatible paired 95% interval helper over per-task values (`row` vs `winner`).
 * Uses the exact paired t-interval for mean/sum statistics (detecting scaling via `aggregate`),
 * avoiding the small-sample undercoverage of naive percentile bootstrapping.
 */
export function pairedInterval(
  row: ReadonlyMap<string, number>,
  winner: ReadonlyMap<string, number>,
  aggregate: (values: readonly number[]) => number,
): readonly [number, number] | null {
  const tasks = [...row.keys()].filter((task) => winner.has(task)).sort();
  const m = tasks.length;
  if (m < MIN_INTERVAL_TASKS) return null;
  const unitScale = aggregate(Array.from({ length: m }, () => 1));
  return pairedTInterval(row, winner, {
    scale: Number.isFinite(unitScale) && unitScale > 0 ? unitScale : 1,
  });
}

const tokenCell = (totals: TokenTotals) =>
  `${compactCount(totals.input)}↑ ${compactCount(totals.output)}↓`;

/** Dense ranking: equal values share a position, the next distinct value takes the following one. */
export function rankPositions<T>(
  entries: readonly T[],
  value: (entry: T) => number,
  higherIsBetter: boolean,
): Map<T, number> {
  const distinct = [...new Set(entries.map(value))].sort((a, b) =>
    higherIsBetter ? b - a : a - b,
  );
  return new Map(entries.map((entry) => [entry, distinct.indexOf(value(entry)) + 1]));
}

interface Measured<V> {
  readonly column: ComparisonColumn;
  readonly value: V;
}

/** Computes the paired 95% interval of `column - reference` over shared tasks and formats its bounds. */
interface IntervalEstimator {
  readonly bounds: (
    column: ComparisonColumn,
    reference: ComparisonColumn,
  ) => readonly [number, number] | null;
  readonly format: (delta: number) => string;
}

/** Δ of one column against a reference column, with its paired interval when there are enough tasks. */
interface Versus {
  readonly delta: string;
  readonly interval?: string;
  readonly tie: boolean;
}

/** One dimension measured over a set of columns, its value type kept inside. */
interface DimensionMeasure {
  readonly dimension: Dimension;
  readonly title: string;
  readonly notes: string[];
  readonly commonTasks: number;
  readonly totalTasks: number;
  /** Columns with a value in this dimension, in input order. */
  readonly columns: readonly ComparisonColumn[];
  readonly positions: ReadonlyMap<ComparisonColumn, number>;
  readonly score: (column: ComparisonColumn) => string;
  /**
   * `column` minus `reference` in the dimension's own units, so fewer resolved reads negative and
   * more time or tokens reads positive, with the interval paired by task.
   */
  readonly compare: (column: ComparisonColumn, reference: ComparisonColumn) => Versus;
}

function dimensionMeasure<V>(
  dimension: Dimension,
  title: string,
  entries: readonly Measured<V>[],
  notes: string[],
  common: number,
  total: number,
  rank: (value: V) => number,
  higherIsBetter: boolean,
  score: (value: V) => string,
  difference: (value: V, reference: V) => string,
  estimator: IntervalEstimator,
): DimensionMeasure {
  const values = new Map(entries.map((entry) => [entry.column, entry.value]));
  const columns = entries.map((entry) => entry.column);
  return {
    dimension,
    title,
    notes,
    commonTasks: common,
    totalTasks: total,
    columns,
    positions: rankPositions(columns, (column) => rank(values.get(column)!), higherIsBetter),
    score: (column) => score(values.get(column)!),
    compare: (column, reference) => {
      const bounds = estimator.bounds(column, reference);
      const result: { delta: string; interval?: string; tie: boolean } = {
        delta: difference(values.get(column)!, values.get(reference)!),
        tie: bounds !== null && bounds[0] <= 0 && bounds[1] >= 0,
      };
      if (bounds) {
        result.interval = `${estimator.format(bounds[0])} to ${estimator.format(bounds[1])}`;
      }
      return result;
    },
  };
}

/**
 * Statistical tier ranking: ordered by score (exact ties go to current), with the top row as the
 * Δ reference. Rows whose paired 95% interval against the current tier's anchor includes zero
 * share that tier's position instead of showing noisy 1st/2nd/3rd/4th ranks.
 */
function ranking(measure: DimensionMeasure, baselines: BaselineComparison[]): DimensionRanking {
  const { positions } = measure;
  const currentFirst = (column: ComparisonColumn) => (column.role === "current" ? 0 : 1);
  const ordered = [...measure.columns].sort(
    (a, b) => positions.get(a)! - positions.get(b)! || currentFirst(a) - currentFirst(b),
  );
  const leader = ordered[0];
  const tiers = new Map<ComparisonColumn, number>();
  let tier = 1;
  let anchor = leader;
  for (const column of ordered) {
    if (column === anchor) {
      tiers.set(column, tier);
      continue;
    }
    const sameRaw = positions.get(column) === positions.get(anchor!);
    const tiedWithAnchor = sameRaw || measure.compare(column, anchor!).tie;
    if (tiedWithAnchor) {
      tiers.set(column, tier);
    } else {
      tier += 1;
      anchor = column;
      tiers.set(column, tier);
    }
  }
  const rows = ordered.map((column) => ({
    column,
    position: tiers.get(column)!,
    score: measure.score(column),
    winner: column === leader,
    ...(column === leader ? { delta: "±0", tie: false } : measure.compare(column, leader!)),
  }));
  const { dimension, title, notes, commonTasks, totalTasks } = measure;
  return { dimension, title, rows, baselines, notes, commonTasks, totalTasks };
}

const taskMap = <T>(tasks: readonly string[], value: (task: string) => T | null) =>
  new Map(
    tasks.flatMap((task) => {
      const measuredValue = value(task);
      return measuredValue === null ? [] : [[task, measuredValue] as const];
    }),
  );

/** Measured resolved/reward/attempt counts for one task over `common` (or all measured trials when omitted). */
function taskResolveCount(
  column: ComparisonColumn,
  task: string,
  common?: ReadonlySet<string>,
): { resolved: number; rewardSum: number; attempts: number } | null {
  const trials = common
    ? comparedTrials(trialsOf(column, task), common)
    : trialsOf(column, task).filter(measured);
  return trials.length
    ? {
        resolved: trials.filter((trial) => trial.reward! >= 1).length,
        rewardSum: sum(trials.map((trial) => clampReward(trial.reward))),
        attempts: trials.length,
      }
    : null;
}

/** Measured resolved/attempt counts per task over the common attempts, the input to pass@k and pass^k. */
function taskCounts(
  column: ComparisonColumn,
  common: ReadonlySet<string>,
): { resolved: number; attempts: number }[] {
  return allTasks([column]).flatMap((task) => {
    const count = taskResolveCount(column, task, common);
    return count ? [count] : [];
  });
}

/** One k for every row, so the columns compare like with like; k = 1 would repeat the score. */
function withPassMetrics(
  correctness: DimensionRanking,
  common: ReadonlySet<string>,
): DimensionRanking {
  const counts = new Map(correctness.rows.map((row) => [row, taskCounts(row.column, common)]));
  const attempts = [...counts.values()].flat().map((count) => count.attempts);
  const k = attempts.length ? Math.min(...attempts) : 0;
  if (k < 2) return correctness;
  return {
    ...correctness,
    passK: k,
    rows: correctness.rows.map((row) => ({
      ...row,
      passAt: passAtK(counts.get(row)!, k),
      passHat: passHatK(counts.get(row)!, k),
    })),
  };
}

/**
 * Correctness, latency, and tokens over `columns`. For live peers (`pairByTask = false`),
 * correctness intersects the exact `(task, attempt)` pairs every column measured; for own-baseline
 * comparisons (`pairByTask = true`), each side uses all of its measured trials on shared tasks so
 * a single live run can compare cleanly against a multi-run pooled baseline.
 */
function measureDimensions(
  columns: readonly ComparisonColumn[],
  extraNotes: readonly string[],
  pairByTask = false,
) {
  const tasks = allTasks(columns);
  // A harness that never reports a dimension (pi may lack tokens) is left out of that ranking
  // and named, instead of emptying every column's common task set.
  const reporting = (value: (column: ComparisonColumn, task: string) => number | null) =>
    columns.filter((column) => tasks.some((task) => value(column, task) !== null));
  const latencyColumns = reporting(taskLatency);
  const tokenColumns = reporting(taskTokens);
  const commonLatency = tasks.filter((task) =>
    latencyColumns.every((column) => taskLatency(column, task) !== null),
  );
  const commonTokens = tasks.filter((task) =>
    tokenColumns.every((column) => taskTokens(column, task) !== null),
  );
  const notes = (used: number, reported: readonly ComparisonColumn[], noun: string) => {
    const lines = [];
    if (reported.length && used < tasks.length)
      lines.push(`over ${used}/${tasks.length} tasks all harnesses completed`);
    const silent = columns
      .filter((column) => !reported.includes(column))
      .map((column) => code(column.label));
    if (silent.length)
      lines.push(`${silent.join(", ")} ${silent.length === 1 ? "reports" : "report"} no ${noun}`);
    return [...lines, ...extraNotes];
  };

  const commonAttempts = commonMeasuredAttempts(columns);
  const totalAttempts = allAttempts(columns).size;
  const sharedResolvedTasks = tasks.filter((task) =>
    columns.every((column) => taskResolveCount(column, task) !== null),
  );
  const correctnessNotes = [
    ...(!pairByTask && commonAttempts.size && commonAttempts.size < totalAttempts
      ? [`over ${commonAttempts.size}/${totalAttempts} task attempts all harnesses measured`]
      : []),
    ...extraNotes,
  ];
  const partial = hasPartialCredit(columns);
  const resolved = columns
    .map((column) => {
      if (!pairByTask) return { column, value: resolvedCount(column, commonAttempts) };
      const counts = sharedResolvedTasks.flatMap((task) => {
        const count = taskResolveCount(column, task);
        return count ? [count] : [];
      });
      return {
        column,
        value: {
          resolved: sum(counts.map((c) => c.resolved)),
          rewardSum: sum(counts.map((c) => c.rewardSum)),
          attempts: sum(counts.map((c) => c.attempts)),
        },
      };
    })
    .filter((entry) => entry.value.attempts > 0);
  const latency = latencyColumns
    .map((column) => ({
      column,
      value: commonLatency.length
        ? median(commonLatency.map((task) => taskLatency(column, task)!))
        : null,
    }))
    .filter((entry): entry is Measured<number> => entry.value !== null);
  const tokens = tokenColumns
    .map((column) => {
      const totals = commonTokens.map((task) => taskTokenTotals(column, task)!);
      return {
        column,
        value: commonTokens.length
          ? { input: sum(totals.map((t) => t.input)), output: sum(totals.map((t) => t.output)) }
          : null,
      };
    })
    .filter((entry): entry is Measured<TokenTotals> => entry.value !== null);

  const resolveTaskList = pairByTask ? sharedResolvedTasks : tasks;
  const resolveCountsMap = (column: ComparisonColumn) =>
    taskMap(resolveTaskList, (task) =>
      taskResolveCount(column, task, pairByTask ? undefined : commonAttempts),
    );

  const scoreNumerator = (value: { resolved: number; rewardSum: number }) =>
    partial ? value.rewardSum : value.resolved;
  const measures: DimensionMeasure[] = [
    dimensionMeasure(
      "resolved",
      "Correctness",
      resolved,
      correctnessNotes,
      pairByTask ? sharedResolvedTasks.length : new Set([...commonAttempts].map(taskOfKey)).size,
      tasks.length,
      (value) => percent(scoreNumerator(value), value.attempts),
      true,
      (value) =>
        partial
          ? `${percent(value.rewardSum, value.attempts)}% (${value.resolved}/${value.attempts} full)`
          : `${value.resolved}/${value.attempts} (${percent(value.resolved, value.attempts)}%)`,
      (value, reference) =>
        formatPercentDelta(
          percent(scoreNumerator(value), value.attempts) -
            percent(scoreNumerator(reference), reference.attempts),
        ),
      {
        bounds: (column, reference) =>
          pairedResolveInterval(resolveCountsMap(column), resolveCountsMap(reference)),
        format: (delta) => formatPercentDelta(Math.round(delta * 100)),
      },
    ),
    dimensionMeasure(
      "latency",
      "Latency",
      latency,
      notes(commonLatency.length, latencyColumns, "latency"),
      commonLatency.length,
      tasks.length,
      (value) => value,
      false,
      compactDuration,
      (value, reference) => formatDurationDelta(value - reference),
      {
        bounds: (column, reference) =>
          pairedWilcoxonInterval(
            taskMap(commonLatency, (task) => taskLatency(column, task)),
            taskMap(commonLatency, (task) => taskLatency(reference, task)),
          ),
        format: formatDurationDelta,
      },
    ),
    dimensionMeasure(
      "tokens",
      "Token usage",
      tokens,
      notes(commonTokens.length, tokenColumns, "tokens"),
      commonTokens.length,
      tasks.length,
      (value) => value.input + value.output,
      false,
      tokenCell,
      (value, reference) =>
        formatTokenDelta(value.input - reference.input, value.output - reference.output),
      {
        bounds: (column, reference) =>
          pairedTInterval(
            taskMap(commonTokens, (task) => taskTokens(column, task)),
            taskMap(commonTokens, (task) => taskTokens(reference, task)),
            { scale: commonTokens.length },
          ),
        format: signedCount,
      },
    ),
  ];
  return { measures, commonAttempts };
}

/**
 * Rankings per dimension over the columns this run measured, plus each of those columns against
 * its own stored baseline. A baseline is measured with its live column alone, paired by task so
 * pooled multi-run baselines use every stored trial without shrinking live peers' sample.
 */
export function rankDimensions(shown: readonly ComparisonColumn[]): DimensionRanking[] {
  // A store reference is another harness's earlier run: context, shown per task, not a contender.
  const columns = shown.filter(ranked);
  const named = (subjects: readonly ComparisonColumn[], text: string) =>
    subjects.length
      ? [
          `${subjects.map((column) => code(column.label)).join(", ")} ${subjects.length === 1 ? "is" : "are"} ${text}`,
        ]
      : [];
  const unrankedNotes = named(
    shown.filter((column) => column.role === "store"),
    "from an earlier run and not ranked",
  );
  const { measures, commonAttempts } = measureDimensions(columns, unrankedNotes, false);
  const pairs = shown
    .filter((column) => column.role === "baseline")
    .flatMap((baseline) => {
      const column = columns.find(
        (candidate) => candidate.result.harness === baseline.result.harness,
      );
      return column
        ? [{ column, baseline, measures: measureDimensions([column, baseline], [], true).measures }]
        : [];
    });
  const rankings = measures.map((measure, index) =>
    ranking(
      measure,
      pairs.flatMap(({ column, baseline, measures: own }) => {
        const pair = own[index]!;
        if (!pair.columns.includes(column) || !pair.columns.includes(baseline)) return [];
        return [
          {
            column,
            baseline,
            score: pair.score(column),
            baselineScore: pair.score(baseline),
            ...pair.compare(column, baseline),
          },
        ];
      }),
    ),
  );
  return [withPassMetrics(rankings[0]!, commonAttempts), ...rankings.slice(1)];
}

/** Unescaped Markdown table; callers pass cells that are already escaped or deliberately formatted. */
function markdownTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [headers, headers.map((_, index) => (index === 0 ? "---" : "---:")), ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

const rowLabel = (row: RankedColumn, soleWinner: boolean) => {
  const tags = [
    row.column.role === "current" ? "Current" : undefined,
    row.winner && soleWinner ? "Winner" : undefined,
  ].filter(Boolean);
  return `${code(row.column.label)}${tags.length ? ` (${tags.join(", ")})` : ""}`;
};
const ordinal = (position: number) =>
  `${position}${position % 100 >= 11 && position % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][position % 10] ?? "th")}`;

function intervalMethodNote(dimension: Dimension): string {
  if (dimension === "resolved")
    return "paired t-interval over tasks with within-task binomial variance floor";
  if (dimension === "latency") return "paired Wilcoxon signed-rank interval over tasks";
  return "paired t-interval over tasks on input + output";
}

/** Caller-named contenders: only these rows (plus the dimension's leaders) are shown; absent ones are noted. */
export interface ContenderSelection {
  readonly columns: readonly ComparisonColumn[];
  /** Contender tokens that matched no column in this run, e.g. `eve@baseline` before a first publish. */
  readonly missing: readonly string[];
}

/**
 * `| Harness | Position | Score | pass@k | pass^k | Δ | 95% CI |` (pass@k and pass^k only for
 * correctness with k ≥ 2) plus one italic note line when the common set, silent columns, absent
 * contenders, or the interval need naming; a Δ whose interval includes zero reads `(tie)` and
 * shares its tier's position. The leading row has `±0`, and `(Winner)` is shown only when a single
 * harness holds 1st place outright. With a selection, only the leading row and the contenders are
 * shown, in that order; positions still rank every column this run measured.
 */
export function renderRankingTable(
  ranking: DimensionRanking,
  selection?: ContenderSelection,
): string {
  const notes = [
    ...ranking.notes,
    ...(selection?.missing ?? []).map((token) => `${code(token)}: not in this run`),
  ];
  const rows = selection
    ? ranking.rows.filter((row) => row.winner || selection.columns.includes(row.column))
    : ranking.rows;
  if (!rows.length) return notes.length ? `No data.\n\n_${notes.join("; ")}_` : "No data.";
  const soleWinner = ranking.rows.filter((row) => row.position === 1).length === 1;
  if (rows.some((row) => row.interval)) {
    notes.push(
      `95% CI: ${intervalMethodNote(ranking.dimension)}, among this run's harnesses only; tie: the interval includes ±0, so tied rows share a position`,
    );
  }
  const table = markdownTable(
    [
      "Harness",
      "Position",
      "Score",
      ...(ranking.passK ? [`pass@${ranking.passK}`, `pass^${ranking.passK}`] : []),
      "Δ",
      "95% CI",
    ],
    rows.map((row) => [
      rowLabel(row, soleWinner),
      ordinal(row.position),
      row.score,
      ...(ranking.passK
        ? [
            row.passAt === undefined ? MISSING : `${Math.round(row.passAt * 100)}%`,
            row.passHat === undefined ? MISSING : `${Math.round(row.passHat * 100)}%`,
          ]
        : []),
      row.tie ? `${row.delta} (tie)` : row.delta,
      row.interval ?? MISSING,
    ]),
  );
  return notes.length ? `${table}\n\n_${notes.join("; ")}_` : table;
}

/**
 * `| Harness | Score | Own baseline | Baseline score | Δ | 95% CI |`: each harness this run measured
 * against its own stored baseline, Δ being this run minus the baseline, plus one italic note line.
 * `null` when no column has a comparable baseline. With a selection, only the baselines it names
 * (`<harness>@baseline`) are shown.
 */
export function renderBaselineTable(
  ranking: DimensionRanking,
  selection?: ContenderSelection,
): string | null {
  const rows = selection
    ? ranking.baselines.filter((row) => selection.columns.includes(row.baseline))
    : ranking.baselines;
  if (!rows.length) return null;
  const notes = [
    "Own baseline: the same harness's stored result from earlier run(s), paired by task and never ranked",
  ];
  if (rows.some((row) => row.interval)) {
    notes.push(
      `95% CI: ${intervalMethodNote(ranking.dimension)}; tie: the interval includes ±0, so this run cannot separate the harness from its baseline`,
    );
  }
  const table = markdownTable(
    ["Harness", "Score", "Own baseline", "Baseline score", "Δ", "95% CI"],
    rows.map((row) => [
      code(row.column.label),
      row.score,
      code(row.baseline.label),
      row.baselineScore,
      row.tie ? `${row.delta} (tie)` : row.delta,
      row.interval ?? MISSING,
    ]),
  );
  return `${table}\n\n_${notes.join("; ")}_`;
}

/** Bolds the best cells of one row; gaps never win and never tie. */
function bold(
  cells: readonly string[],
  values: readonly (number | null)[],
  lowerIsBetter: boolean,
): string[] {
  const present = values.filter((value): value is number => value !== null);
  if (!present.length) return [...cells];
  const best = lowerIsBetter ? Math.min(...present) : Math.max(...present);
  return cells.map((cell, index) => (values[index] === best ? `**${cell}**` : cell));
}

/**
 * Three Markdown tables — Correctness, Latency, Tokens — with one column per harness and one row
 * per task plus a closing total/median row; the best cell of every row is bold.
 */
export function renderDimensionTables(
  columns: readonly ComparisonColumn[],
): Record<Dimension, string> {
  const escape = (value: string) => escapeReportText(value, "markdown");
  const tasks = allTasks(columns);
  const headers = ["Task", ...columns.map((column) => escape(column.label))];
  const row = (
    label: string,
    cells: readonly string[],
    values: readonly (number | null)[],
    lowerIsBetter: boolean,
  ) => [label, ...bold(cells, values, lowerIsBetter)];

  const partial = hasPartialCredit(columns);
  const resolvedRows = tasks.map((task) => {
    const counts = columns.map((column) => {
      const trials = trialsOf(column, task).filter(measured);
      return trials.length
        ? {
            resolved: trials.filter((trial) => trial.reward! >= 1).length,
            rewardSum: sum(trials.map((trial) => clampReward(trial.reward))),
            attempts: trials.length,
          }
        : null;
    });
    return row(
      escape(task),
      counts.map((count) =>
        count
          ? partial
            ? `${percent(count.rewardSum, count.attempts)}% (${count.resolved}/${count.attempts})`
            : `${count.resolved}/${count.attempts}`
          : MISSING,
      ),
      counts.map((count) =>
        count ? (partial ? count.rewardSum : count.resolved) / count.attempts : null,
      ),
      false,
    );
  });
  // Task rows show each column's own measured attempts; for ranked columns the total counts only
  // the attempts every ranked column measured, while pooled baselines keep all of their measured
  // attempts on those shared tasks.
  const commonAttempts = commonMeasuredAttempts(columns.filter(ranked));
  const commonTasksSet = new Set([...commonAttempts].map(taskOfKey));
  const rankedAttempts = allAttempts(columns.filter(ranked)).size;
  const totals = columns.map((column) => {
    if (pooledRunCount(column) > 1) {
      const trials = column.result.trials.filter(
        (trial) => measured(trial) && commonTasksSet.has(trial.task),
      );
      return {
        resolved: trials.filter((trial) => trial.reward! >= 1).length,
        rewardSum: sum(trials.map((trial) => clampReward(trial.reward))),
        attempts: trials.length,
      };
    }
    return resolvedCount(column, commonAttempts);
  });
  const totalLabel =
    commonAttempts.size < rankedAttempts
      ? `Total over ${commonAttempts.size}/${rankedAttempts} shared attempts`
      : "Total";
  resolvedRows.push(
    row(
      totalLabel,
      totals.map((count) =>
        count.attempts
          ? partial
            ? `${percent(count.rewardSum, count.attempts)}% (${count.resolved}/${count.attempts})`
            : `${count.resolved}/${count.attempts}`
          : MISSING,
      ),
      totals.map((count) =>
        count.attempts ? (partial ? count.rewardSum : count.resolved) / count.attempts : null,
      ),
      false,
    ),
  );

  const latencyByColumn = columns.map((column) => tasks.map((task) => taskLatency(column, task)));
  const latencyRows = tasks.map((task, index) => {
    const values = latencyByColumn.map((medians) => medians[index] ?? null);
    return row(
      escape(task),
      values.map((value) => (value === null ? MISSING : compactDuration(value))),
      values,
      true,
    );
  });
  const latencyMedians = latencyByColumn.map((medians) =>
    median(medians.filter((entry): entry is number => entry !== null)),
  );
  latencyRows.push(
    row(
      "Median",
      latencyMedians.map((value) => (value === null ? MISSING : compactDuration(value))),
      latencyMedians,
      true,
    ),
  );

  // Per-task cells are medians per completed or timed-out attempt; a cell with either direction missing is a gap.
  const tokenRows = tasks.map((task) => {
    const medians = columns.map((column) => {
      const trials = trialsOf(column, task).filter(isEfficiencySample);
      const input = median(trials.map((trial) => trial.usage?.inputTokens).filter(finite));
      const output = median(trials.map((trial) => trial.usage?.outputTokens).filter(finite));
      return { input, output };
    });
    const cell = (value: { input: number | null; output: number | null }) =>
      value.input === null && value.output === null
        ? MISSING
        : `${value.input === null ? MISSING : compactCount(value.input)}↑ ${value.output === null ? MISSING : compactCount(value.output)}↓`;
    return row(
      escape(task),
      medians.map(cell),
      medians.map((value) =>
        value.input === null || value.output === null ? null : value.input + value.output,
      ),
      true,
    );
  });
  // A total covering fewer than every trial (a crash, a gap, or missing usage) is shown but never bold.
  const tokenTotals = columns.map((column) => {
    const trials = column.result.trials;
    const samples = trials.filter(isEfficiencySample);
    const inputs = samples.map((trial) => trial.usage?.inputTokens).filter(finite);
    const outputs = samples.map((trial) => trial.usage?.outputTokens).filter(finite);
    if (!inputs.length && !outputs.length) return null;
    const covered = Math.min(inputs.length, outputs.length);
    const runs = pooledRunCount(column);
    return {
      input: sum(inputs) / runs,
      output: sum(outputs) / runs,
      covered,
      trials: trials.length,
    };
  });
  tokenRows.push(
    row(
      "Total",
      tokenTotals.map((value) =>
        value === null
          ? MISSING
          : `${tokenCell(value)}${value.covered === value.trials ? "" : ` (${value.covered}/${value.trials} trials)`}`,
      ),
      tokenTotals.map((value) =>
        value === null || value.covered !== value.trials ? null : value.input + value.output,
      ),
      true,
    ),
  );

  return {
    resolved: markdownTable(headers, resolvedRows),
    latency: markdownTable(headers, latencyRows),
    tokens: markdownTable(headers, tokenRows),
  };
}

/**
 * `## <Dimension>` sections: the ranking table, the own-baseline table when there is one, then the
 * full per-task table inside a collapsible block.
 */
export function renderDimensionSections(columns: readonly ComparisonColumn[]): string {
  const tables = renderDimensionTables(columns);
  return rankDimensions(columns)
    .map((ranking) =>
      [
        `## ${ranking.title}`,
        "",
        renderRankingTable(ranking),
        "",
        ...[renderBaselineTable(ranking)].flatMap((table) => (table ? [table, ""] : [])),
        "<details><summary>All harnesses and tasks</summary>",
        "",
        tables[ranking.dimension],
        "",
        "</details>",
      ].join("\n"),
    )
    .join("\n\n");
}

export interface TaskLoss {
  readonly task: string;
  /** Why the subject lost, naming the columns that beat it. */
  readonly reason: string;
}

/**
 * Tasks where `subject` is beaten: another column resolved more of the attempts both measured,
 * or resolved as many while being both faster and cheaper in tokens. Unmeasured attempts and
 * other harnesses' stored results never count; the subject's own baseline does.
 */
export function taskLosses(
  subject: ComparisonColumn,
  candidates: readonly ComparisonColumn[],
): TaskLoss[] {
  // Another harness's stored result is a different day, not this run's competition; the subject's
  // own baseline still flags a regression.
  const others = candidates.filter(
    (column) =>
      ranked(column) ||
      (column.role === "baseline" && column.result.harness === subject.result.harness),
  );
  const measuredKeys = (column: ComparisonColumn) =>
    new Set(column.result.trials.filter(measured).map(attemptKey));
  const mineKeys = measuredKeys(subject);
  const shared = new Map(
    others.map((other) => [
      other,
      new Set([...measuredKeys(other)].filter((key) => mineKeys.has(key))),
    ]),
  );
  const pairRate = (
    column: ComparisonColumn,
    other: ComparisonColumn,
    task: string,
  ): readonly [number, number] | null => {
    if (other.role === "baseline") {
      const a = taskResolveCount(column, task);
      const b = taskResolveCount(other, task);
      return a && b ? [a.rewardSum / a.attempts, b.rewardSum / b.attempts] : null;
    }
    const common = shared.get(other)!;
    const a = taskResolveCount(column, task, common);
    const b = taskResolveCount(other, task, common);
    return a && b ? [a.rewardSum / a.attempts, b.rewardSum / b.attempts] : null;
  };
  const losses: TaskLoss[] = [];
  for (const task of allTasks([subject])) {
    const outscored = others.filter((other) => {
      const pair = pairRate(subject, other, task);
      return pair !== null && pair[1] > pair[0];
    });
    if (outscored.length) {
      losses.push({ task, reason: `lost to ${outscored.map((other) => other.label).join(", ")}` });
      continue;
    }
    const latency = taskLatency(subject, task);
    const tokens = taskTokens(subject, task);
    if (latency === null || tokens === null) continue;
    const dominating = others.filter((other) => {
      const pair = pairRate(subject, other, task);
      const otherLatency = taskLatency(other, task);
      const otherTokens = taskTokens(other, task);
      return (
        pair !== null &&
        pair[1] === pair[0] &&
        otherLatency !== null &&
        otherTokens !== null &&
        otherLatency < latency &&
        otherTokens < tokens
      );
    });
    if (dominating.length)
      losses.push({
        task,
        reason: `slower and more tokens than ${dominating.map((other) => other.label).join(", ")}`,
      });
  }
  return losses;
}
