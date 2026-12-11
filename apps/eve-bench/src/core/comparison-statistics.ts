import { isEfficiencySample } from "./measurement.ts";
import type { JobResult } from "./result.ts";

/**
 * Task-paired comparison statistics.
 *
 * Attempts of one task are not independent: outcomes, cost, and latency are driven mostly by the
 * task. Every interval and test therefore treats the task as the unit — contenders are paired by
 * task, confidence intervals use exact finite-sample paired Student-t (with a Jeffreys within-task
 * binomial variance floor for rates) or Wilcoxon signed-rank Walsh-average bounds over at least
 * five shared tasks, and p-values flip the sign of per-task differences. Any Monte Carlo fallback
 * (above 16 differing tasks) is seeded so a report renders identically from the same results.
 *
 * Resolve rate counts every attempt, so a crash after a model call is a 0. Latency, median cost,
 * and the cost and token ratios use only attempts that completed or timed out: a crash is fast
 * and cheap, and counting it would reward failing. Totals are spend and include every attempt.
 */

export type ComparisonMetric = "resolveRate" | "costUsd" | "inputTokens" | "latencyMs";

export interface ContenderScore {
  readonly contender: string;
  readonly attempts: number;
  readonly resolved: number;
  /** Resolved attempts per attempt, with a 95% finite-sample interval over tasks. */
  readonly resolveRate: Interval;
  /** Mean clamped [0, 1] reward per attempt (equals resolveRate for binary datasets). */
  readonly meanReward: Interval;
  /** Total spend over every attempt; null unless every attempt reports a cost. */
  readonly costUsd: number | null;
  /** Median agent-model cost per completed or timed-out trial across all tasks. */
  readonly medianCostUsd: number | null;
  readonly costPerResolvedUsd: number | null;
  readonly inputTokens: number | null;
  /** Cache-read share of input tokens. */
  readonly cachedShare: number | null;
  readonly outputTokens: number | null;
  /** Agent duration quantiles over completed or timed-out trials. */
  readonly latencyP50Ms: number | null;
  readonly latencyP90Ms: number | null;
}

export interface Interval {
  readonly estimate: number;
  readonly low: number | null;
  readonly high: number | null;
}

export interface PairedEffect {
  readonly contender: string;
  readonly metric: ComparisonMetric;
  /** Tasks where both sides have the metric. */
  readonly tasks: number;
  /** Tasks where the contender beats or trails the baseline on this metric. */
  readonly better: number;
  readonly worse: number;
  /**
   * Resolve rate: mean per-task difference in resolved share (contender − baseline). Other metrics:
   * Hodges–Lehmann estimate of the per-task ratio (contender ÷ baseline), so 0.5 is half the
   * baseline and one outlying task cannot swing it.
   */
  readonly effect: Interval | null;
  /**
   * Two-sided sign-flip test over tasks, exact up to 16 differing tasks: on the differences for
   * resolve rate, and on their signed ranks (Wilcoxon signed-rank) for ratio metrics.
   */
  readonly p: number | null;
  /** Holm-adjusted across the contenders compared on the same metric. */
  readonly adjustedP: number | null;
  readonly verdict: "better" | "worse" | "inconclusive";
}

export interface TaskCell {
  readonly attempts: number;
  readonly resolved: number;
  /** Mean clamped [0, 1] reward over trials with a finite reward (equals resolved/attempts when binary). */
  readonly meanReward: number | null;
  /** Mean spend per attempt over every attempt, used for totals; null unless every attempt reports it. */
  readonly costUsd: number | null;
  /** Median cost per completed or timed-out attempt. */
  readonly medianCostUsd: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Median agent duration per completed or timed-out attempt. */
  readonly latencyMs: number | null;
  /** Task-paired effect inputs: mean cost and input tokens per completed or timed-out attempt. */
  readonly efficiency: { readonly costUsd: number | null; readonly inputTokens: number | null };
}

export interface TaskRow {
  readonly task: string;
  /** One cell per contender, in contender order. */
  readonly cells: readonly TaskCell[];
  /** Every contender resolved every attempt, or none resolved any: the task does not separate them. */
  readonly spread: "all resolved" | "none resolved" | "mixed";
}

export interface ComparisonSummary {
  readonly baseline: string;
  readonly contenders: readonly string[];
  readonly scores: readonly ContenderScore[];
  readonly effects: readonly PairedEffect[];
  readonly tasks: readonly TaskRow[];
  readonly method: {
    readonly unit: "task";
    readonly confidence: 0.95;
    readonly minIntervalTasks: number;
    readonly alpha: 0.05;
  };
}

export const METRICS: readonly ComparisonMetric[] = [
  "resolveRate",
  "costUsd",
  "inputTokens",
  "latencyMs",
];
/** Below this, task-level intervals are too erratic to read. */
export const MIN_INTERVAL_TASKS = 5;
const SIGN_FLIP_RESAMPLES = 10_000;
const EXACT_LIMIT = 16;
const ALPHA = 0.05;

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

/** Two-sided 95% Student-t confidence interval over per-task values (`m >= MIN_INTERVAL_TASKS`). */
export function tIntervalFromValues(
  values: readonly number[],
  options: PairedTIntervalOptions = {},
): readonly [number, number] | null {
  const m = values.length;
  if (m < MIN_INTERVAL_TASKS) return null;
  const meanVal = sum(values) / m;
  const sampleVar = sum(values.map((value) => (value - meanVal) ** 2)) / (m - 1);
  const seMean = Math.sqrt(Math.max(sampleVar / m, options.minVariance ?? 0));
  const scale = options.scale ?? 1;
  const half = studentT975(m - 1) * seMean * scale;
  const center = meanVal * scale;
  const low = options.clamp ? Math.max(options.clamp[0], center - half) : center - half;
  const high = options.clamp ? Math.min(options.clamp[1], center + half) : center + half;
  return [low, high];
}

/**
 * Two-sided 95% Wilcoxon signed-rank (Walsh-average) interval over per-task differences; falls
 * back to Student-t at M = 5 where exact Wilcoxon has minimum two-sided p = 0.0625.
 */
export function wilcoxonIntervalFromValues(
  values: readonly number[],
): readonly [number, number] | null {
  const m = values.length;
  if (m < MIN_INTERVAL_TASKS) return null;
  if (m === 5) return tIntervalFromValues(values);
  const walsh: number[] = [];
  for (let i = 0; i < m; i++) {
    for (let j = i; j < m; j++) walsh.push((values[i]! + values[j]!) / 2);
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
  return tIntervalFromValues(
    tasks.map((task) => row.get(task)! - winner.get(task)!),
    options,
  );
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
  return wilcoxonIntervalFromValues(tasks.map((task) => row.get(task)! - winner.get(task)!));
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

/** Expects results that already passed the comparison's control and completeness checks. */
export function summarizeComparison(
  results: readonly JobResult[],
  contenders: readonly string[],
): ComparisonSummary {
  const tasks = [
    ...new Set(results.flatMap((result) => result.trials.map((trial) => trial.task))),
  ].sort();
  const cells = results.map(
    (result) => new Map(tasks.map((task) => [task, taskCell(result, task)])),
  );
  const scores = results.map((result, index) =>
    score(result, contenders[index]!, tasks, cells[index]!),
  );

  const raw = results
    .slice(1)
    .flatMap((_, offset) =>
      METRICS.map((metric) =>
        pairedEffect(contenders[offset + 1]!, metric, tasks, cells[0]!, cells[offset + 1]!),
      ),
    );
  const adjusted = Array.from({ length: raw.length }, (): number | null => null);
  for (const metric of METRICS) {
    const family = raw.flatMap((effect, index) => (effect.metric === metric ? [index] : []));
    const values = holm(family.map((index) => raw[index]!.p));
    family.forEach((index, rank) => (adjusted[index] = values[rank]!));
  }
  const effects: PairedEffect[] = raw.map((effect, index) => ({
    ...effect,
    adjustedP: adjusted[index]!,
    verdict: verdict(effect, adjusted[index]!),
  }));

  return {
    baseline: contenders[0]!,
    contenders,
    scores,
    effects,
    tasks: tasks.map((task) => {
      const row = cells.map((map) => map.get(task)!);
      const all = row.every((cell) => cell.resolved === cell.attempts);
      const none = row.every((cell) => cell.resolved === 0);
      return { task, cells: row, spread: all ? "all resolved" : none ? "none resolved" : "mixed" };
    }),
    method: {
      unit: "task",
      confidence: 0.95,
      minIntervalTasks: MIN_INTERVAL_TASKS,
      alpha: ALPHA,
    },
  };
}

type Trial = JobResult["trials"][number];

function meanOf(
  trials: readonly Trial[],
  read: (trial: Trial) => number | undefined,
): number | null {
  return trials.length > 0 && trials.every((trial) => nonnegative(read(trial)))
    ? trials.reduce((sum, trial) => sum + read(trial)!, 0) / trials.length
    : null;
}

function medianCost(trials: readonly Trial[]): number | null {
  return trials.length > 0 && trials.every((trial) => nonnegative(trial.usage?.costUsd))
    ? median(trials.map((trial) => trial.usage!.costUsd!))
    : null;
}

function clampReward(value: unknown): number {
  if (!finite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function taskCell(result: JobResult, task: string): TaskCell {
  const trials = result.trials.filter((trial) => trial.task === task);
  const samples = trials.filter(isEfficiencySample);
  return {
    attempts: trials.length,
    resolved: trials.filter((trial) => finite(trial.reward) && trial.reward >= 1).length,
    meanReward:
      trials.length > 0
        ? sum(trials.map((trial) => clampReward(trial.reward))) / trials.length
        : null,
    costUsd: meanOf(trials, (trial) => trial.usage?.costUsd),
    medianCostUsd: medianCost(samples),
    inputTokens: meanOf(trials, (trial) => trial.usage?.inputTokens),
    outputTokens: meanOf(trials, (trial) => trial.usage?.outputTokens),
    latencyMs: median(durations(samples)),
    efficiency: {
      costUsd: meanOf(samples, (trial) => trial.usage?.costUsd),
      inputTokens: meanOf(samples, (trial) => trial.usage?.inputTokens),
    },
  };
}

function score(
  result: JobResult,
  contender: string,
  tasks: readonly string[],
  cells: ReadonlyMap<string, TaskCell>,
): ContenderScore {
  const trials = result.trials;
  const samples = trials.filter(isEfficiencySample);
  const total = (read: (trial: Trial) => number | undefined) =>
    trials.length > 0 && trials.every((trial) => nonnegative(read(trial)))
      ? trials.reduce((sum, trial) => sum + read(trial)!, 0)
      : null;
  const resolved = trials.filter((trial) => finite(trial.reward) && trial.reward >= 1).length;
  const rewardSum = trials.reduce((acc, trial) => acc + clampReward(trial.reward), 0);
  const costUsd = total((trial) => trial.usage?.costUsd);
  const inputTokens = total((trial) => trial.usage?.inputTokens);
  const cachedTokens = total((trial) => trial.usage?.cachedTokens);
  const resolveTasks: { readonly score: number; readonly attempts: number }[] = [];
  const rewardTasks: { readonly score: number; readonly attempts: number }[] = [];
  for (const task of tasks) {
    const cell = cells.get(task)!;
    if (cell.attempts === 0) continue;
    resolveTasks.push({ score: cell.resolved, attempts: cell.attempts });
    rewardTasks.push({ score: (cell.meanReward ?? 0) * cell.attempts, attempts: cell.attempts });
  }
  const latencies = durations(samples);
  return {
    contender,
    attempts: trials.length,
    resolved,
    resolveRate: {
      estimate: trials.length ? resolved / trials.length : 0,
      ...singleRateInterval(resolveTasks),
    },
    meanReward: {
      estimate: trials.length ? rewardSum / trials.length : 0,
      ...singleRateInterval(rewardTasks),
    },
    costUsd,
    medianCostUsd: medianCost(samples),
    costPerResolvedUsd: costUsd !== null && resolved > 0 ? costUsd / resolved : null,
    inputTokens,
    cachedShare: inputTokens && cachedTokens !== null ? cachedTokens / inputTokens : null,
    outputTokens: total((trial) => trial.usage?.outputTokens),
    latencyP50Ms: quantile(latencies, 0.5),
    latencyP90Ms: quantile(latencies, 0.9),
  };
}

function singleRateInterval(
  entries: readonly { readonly score: number; readonly attempts: number }[],
): { readonly low: number | null; readonly high: number | null } {
  const m = entries.length;
  if (m < MIN_INTERVAL_TASKS) return { low: null, high: null };
  const rates: number[] = [];
  let withinVar = 0;
  for (const entry of entries) {
    rates.push(entry.score / entry.attempts);
    const p = (entry.score + 0.5) / (entry.attempts + 1);
    withinVar += (p * (1 - p)) / entry.attempts;
  }
  const bounds = tIntervalFromValues(rates, {
    minVariance: withinVar / (m * m),
    clamp: [0, 1],
  });
  return bounds ? { low: bounds[0], high: bounds[1] } : { low: null, high: null };
}

function pairedEffect(
  contender: string,
  metric: ComparisonMetric,
  tasks: readonly string[],
  baseline: ReadonlyMap<string, TaskCell>,
  candidate: ReadonlyMap<string, TaskCell>,
): Omit<PairedEffect, "adjustedP" | "verdict"> {
  const differences: number[] = [];
  const baselineRates = new Map<string, { readonly resolved: number; readonly attempts: number }>();
  const candidateRates = new Map<
    string,
    { readonly resolved: number; readonly attempts: number }
  >();
  for (const task of tasks) {
    const a = baseline.get(task)!;
    const b = candidate.get(task)!;
    if (metric === "resolveRate") {
      if (a.attempts && b.attempts) {
        differences.push(b.resolved / b.attempts - a.resolved / a.attempts);
        baselineRates.set(task, { resolved: a.resolved, attempts: a.attempts });
        candidateRates.set(task, { resolved: b.resolved, attempts: b.attempts });
      }
      continue;
    }
    const x = metric === "latencyMs" ? a.latencyMs : a.efficiency[metric];
    const y = metric === "latencyMs" ? b.latencyMs : b.efficiency[metric];
    // A ratio needs both sides measured and nonzero; a free or instant side has no finite ratio.
    if (x !== null && y !== null && x > 0 && y > 0) differences.push(Math.log(y / x));
  }
  const lowerIsBetter = metric !== "resolveRate";
  const better = differences.filter((d) => (lowerIsBetter ? d < 0 : d > 0)).length;
  const worse = differences.filter((d) => (lowerIsBetter ? d > 0 : d < 0)).length;
  const base = { contender, metric, tasks: differences.length, better, worse };
  if (differences.length === 0) return { ...base, effect: null, p: null };
  const rate = metric === "resolveRate";
  const toEffect = rate ? (value: number) => value : Math.exp;
  const statistic = rate ? mean : hodgesLehmann;
  const bounds = rate
    ? pairedResolveInterval(candidateRates, baselineRates)
    : wilcoxonIntervalFromValues(differences);
  return {
    ...base,
    effect: {
      estimate: toEffect(statistic(differences)),
      low: bounds === null ? null : toEffect(bounds[0]),
      high: bounds === null ? null : toEffect(bounds[1]),
    },
    p: signFlipP(rate ? differences : signedRanks(differences)),
  };
}

function verdict(effect: Omit<PairedEffect, "adjustedP" | "verdict">, adjustedP: number | null) {
  if (adjustedP === null || adjustedP >= ALPHA || !effect.effect) return "inconclusive" as const;
  const favorable =
    effect.metric === "resolveRate" ? effect.effect.estimate > 0 : effect.effect.estimate < 1;
  return favorable ? ("better" as const) : ("worse" as const);
}

/** Two-sided paired randomization test of the mean difference against zero. */
export function signFlipP(differences: readonly number[]): number | null {
  const values = differences.filter((d) => d !== 0);
  if (differences.length < 2) return null;
  if (values.length === 0) return 1;
  // Differences within rounding of the observed statistic count as at least as extreme.
  const observed = Math.abs(sum(values)) - 1e-12;
  if (values.length <= EXACT_LIMIT) {
    const permutations = 2 ** values.length;
    let extreme = 0;
    for (let mask = 0; mask < permutations; mask++) {
      let total = 0;
      for (let index = 0; index < values.length; index++)
        total += mask & (1 << index) ? -values[index]! : values[index]!;
      if (Math.abs(total) >= observed) extreme++;
    }
    return extreme / permutations;
  }
  const random = generator(0x5eed);
  let extreme = 0;
  for (let draw = 0; draw < SIGN_FLIP_RESAMPLES; draw++) {
    let total = 0;
    for (const value of values) total += random() < 0.5 ? -value : value;
    if (Math.abs(total) >= observed) extreme++;
  }
  return (extreme + 1) / (SIGN_FLIP_RESAMPLES + 1);
}

/** Median of all pairwise (Walsh) averages: the estimator that pairs with the signed-rank test. */
export function hodgesLehmann(values: readonly number[]): number {
  const averages: number[] = [];
  for (let i = 0; i < values.length; i++)
    for (let j = i; j < values.length; j++) averages.push((values[i]! + values[j]!) / 2);
  return median(averages)!;
}

/** Signed ranks of |d| with ties averaged; zeros keep rank 0 so the test ignores them. */
export function signedRanks(values: readonly number[]): number[] {
  const nonzero = values
    .map((value, index) => ({ value, index }))
    .filter((entry) => entry.value !== 0);
  nonzero.sort((a, b) => Math.abs(a.value) - Math.abs(b.value));
  const ranks = values.map(() => 0);
  for (let start = 0; start < nonzero.length;) {
    let end = start;
    while (
      end + 1 < nonzero.length &&
      Math.abs(nonzero[end + 1]!.value) === Math.abs(nonzero[start]!.value)
    )
      end++;
    for (let k = start; k <= end; k++)
      ranks[nonzero[k]!.index] = Math.sign(nonzero[k]!.value) * ((start + end) / 2 + 1);
    start = end + 1;
  }
  return ranks;
}

/** Holm step-down adjustment; missing p-values stay missing and do not count toward the family. */
export function holm(values: readonly (number | null)[]): (number | null)[] {
  const present = values
    .map((p, index) => ({ p, index }))
    .filter((entry): entry is { p: number; index: number } => entry.p !== null)
    .sort((a, b) => a.p - b.p);
  const adjusted: (number | null)[] = values.map(() => null);
  let running = 0;
  present.forEach((entry, rank) => {
    running = Math.max(running, Math.min(1, (present.length - rank) * entry.p));
    adjusted[entry.index] = running;
  });
  return adjusted;
}

/** mulberry32: small, fast, and deterministic across platforms. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function durations(trials: readonly Trial[]): number[] {
  return trials.flatMap((trial) =>
    trial.agent?.status !== "skipped" && nonnegative(trial.agent?.durationMs)
      ? [trial.agent.durationMs]
      : [],
  );
}

function quantile(values: readonly number[], q: number, sorted = false): number | null {
  if (values.length === 0) return null;
  const ordered = sorted ? values : [...values].sort((a, b) => a - b);
  const position = (ordered.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return ordered[lower]! + (ordered[upper]! - ordered[lower]!) * (position - lower);
}

function median(values: readonly number[]): number | null {
  return quantile(values, 0.5);
}

function mean(values: readonly number[]): number {
  return sum(values) / values.length;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonnegative(value: unknown): value is number {
  return finite(value) && value >= 0;
}
