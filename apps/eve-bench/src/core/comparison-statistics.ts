import { isEfficiencySample } from "./measurement.ts";
import type { JobResult, TrialResult } from "./result.ts";

export type ComparisonMetric = "resolveRate" | "costUsd" | "inputTokens" | "latencyMs";

export interface ContenderScore {
  readonly contender: string;
  readonly attempts: number;
  readonly resolved: number;
  /** Resolved attempts per attempt, with a 95% interval from resampling tasks. */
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
    readonly bootstrapResamples: number;
    readonly alpha: 0.05;
  };
}

export const BOOTSTRAP_RESAMPLES = 10_000;
const METRICS: readonly ComparisonMetric[] = ["resolveRate", "costUsd", "inputTokens", "latencyMs"];
const EXACT_LIMIT = 16;
const ALPHA = 0.05;
const Z_975 = 1.959963984540054;
const MIN_INTERVAL_TASKS = 5;

/** Sum in input order. */
export const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const nonnegative = (value: unknown): value is number => finite(value) && value >= 0;

export const wholeCount = (value: unknown): value is number =>
  nonnegative(value) && Number.isSafeInteger(value);

/** A reward clamped to [0, 1]; a missing or non-finite reward is 0. */
export const clampReward = (value: unknown) =>
  finite(value) ? Math.max(0, Math.min(1, value)) : 0;

/** Middle value, or the mean of the two middle values; null for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function quantile(values: readonly number[], q: number, sorted = false): number | null {
  if (values.length === 0) return null;
  const ordered = sorted ? values : [...values].sort((a, b) => a - b);
  const position = (ordered.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return ordered[lower]! + (ordered[upper]! - ordered[lower]!) * (position - lower);
}

const mean = (values: readonly number[]) => sum(values) / values.length;

function walshAverages(values: readonly number[]): number[] {
  const averages: number[] = [];
  for (let i = 0; i < values.length; i++)
    for (let j = i; j < values.length; j++) averages.push((values[i]! + values[j]!) / 2);
  return averages;
}

/**
 * Task-paired comparison of contenders against the first. The task is the sampling unit: contenders
 * are paired by task, intervals resample tasks (seeded, so a report renders identically), and tests
 * flip the sign of per-task differences. Resolve rate counts every attempt; latency, median cost,
 * and ratios use only completed or timed-out attempts; totals are spend over every attempt.
 * Expects results that already passed the comparison's control and completeness checks.
 */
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
  const raw = results
    .slice(1)
    .flatMap((_, offset) =>
      METRICS.map((metric) =>
        pairedEffect(contenders[offset + 1]!, metric, tasks, cells[0]!, cells[offset + 1]!),
      ),
    );
  const adjusted: (number | null)[] = raw.map(() => null);
  for (const metric of METRICS) {
    const family = raw.flatMap((effect, index) => (effect.metric === metric ? [index] : []));
    const values = holm(family.map((index) => raw[index]!.p));
    family.forEach((index, rank) => (adjusted[index] = values[rank]!));
  }
  return {
    baseline: contenders[0]!,
    contenders,
    scores: results.map((result, index) => score(result, contenders[index]!, tasks, cells[index]!)),
    effects: raw.map((effect, index) => ({
      ...effect,
      adjustedP: adjusted[index]!,
      verdict: verdict(effect, adjusted[index]!),
    })),
    tasks: tasks.map((task) => {
      const row = cells.map((map) => map.get(task)!);
      const all = row.every((cell) => cell.resolved === cell.attempts);
      const none = row.every((cell) => cell.resolved === 0);
      return { task, cells: row, spread: all ? "all resolved" : none ? "none resolved" : "mixed" };
    }),
    method: {
      unit: "task",
      confidence: 0.95,
      bootstrapResamples: BOOTSTRAP_RESAMPLES,
      alpha: ALPHA,
    },
  };
}

type Read = (trial: TrialResult) => number | undefined;

const reported = (trials: readonly TrialResult[], read: Read) =>
  trials.length > 0 && trials.every((trial) => nonnegative(read(trial)));

const total = (trials: readonly TrialResult[], read: Read) =>
  reported(trials, read) ? sum(trials.map((trial) => read(trial)!)) : null;

function meanOf(trials: readonly TrialResult[], read: Read) {
  const value = total(trials, read);
  return value === null ? null : value / trials.length;
}

const resolvedCount = (trials: readonly TrialResult[]) =>
  trials.filter((trial) => finite(trial.reward) && trial.reward >= 1).length;

const durations = (trials: readonly TrialResult[]) =>
  trials.flatMap((trial) =>
    trial.agent?.status !== "skipped" && nonnegative(trial.agent?.durationMs)
      ? [trial.agent.durationMs]
      : [],
  );

const medianCost = (trials: readonly TrialResult[]) =>
  reported(trials, (trial) => trial.usage?.costUsd)
    ? quantile(
        trials.map((trial) => trial.usage!.costUsd!),
        0.5,
      )
    : null;

function taskCell(result: JobResult, task: string): TaskCell {
  const trials = result.trials.filter((trial) => trial.task === task);
  const samples = trials.filter(isEfficiencySample);
  return {
    attempts: trials.length,
    resolved: resolvedCount(trials),
    meanReward:
      trials.length > 0
        ? sum(trials.map((trial) => clampReward(trial.reward))) / trials.length
        : null,
    costUsd: meanOf(trials, (trial) => trial.usage?.costUsd),
    medianCostUsd: medianCost(samples),
    inputTokens: meanOf(trials, (trial) => trial.usage?.inputTokens),
    outputTokens: meanOf(trials, (trial) => trial.usage?.outputTokens),
    latencyMs: quantile(durations(samples), 0.5),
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
  const resolved = resolvedCount(trials);
  const rewardSum = trials.reduce((acc, trial) => acc + clampReward(trial.reward), 0);
  const costUsd = total(trials, (trial) => trial.usage?.costUsd);
  const inputTokens = total(trials, (trial) => trial.usage?.inputTokens);
  const cachedTokens = total(trials, (trial) => trial.usage?.cachedTokens);
  const rate = (estimate: number, perTask: (cell: TaskCell) => number): Interval => ({
    estimate: trials.length ? estimate / trials.length : 0,
    ...percentileInterval(
      bootstrap(
        tasks.map((task) => perTask(cells.get(task)!)),
        mean,
      ),
    ),
  });
  const latencies = durations(trials.filter(isEfficiencySample));
  return {
    contender,
    attempts: trials.length,
    resolved,
    resolveRate: rate(resolved, (cell) => (cell.attempts ? cell.resolved / cell.attempts : 0)),
    meanReward: rate(rewardSum, (cell) => cell.meanReward ?? 0),
    costUsd,
    medianCostUsd: medianCost(trials.filter(isEfficiencySample)),
    costPerResolvedUsd: costUsd !== null && resolved > 0 ? costUsd / resolved : null,
    inputTokens,
    cachedShare: inputTokens && cachedTokens !== null ? cachedTokens / inputTokens : null,
    outputTokens: total(trials, (trial) => trial.usage?.outputTokens),
    latencyP50Ms: quantile(latencies, 0.5),
    latencyP90Ms: quantile(latencies, 0.9),
  };
}

function pairedEffect(
  contender: string,
  metric: ComparisonMetric,
  tasks: readonly string[],
  baseline: ReadonlyMap<string, TaskCell>,
  candidate: ReadonlyMap<string, TaskCell>,
): Omit<PairedEffect, "adjustedP" | "verdict"> {
  const rate = metric === "resolveRate";
  const differences: number[] = [];
  for (const task of tasks) {
    const a = baseline.get(task)!;
    const b = candidate.get(task)!;
    if (metric === "resolveRate") {
      if (a.attempts && b.attempts)
        differences.push(b.resolved / b.attempts - a.resolved / a.attempts);
      continue;
    }
    const x = metric === "latencyMs" ? a.latencyMs : a.efficiency[metric];
    const y = metric === "latencyMs" ? b.latencyMs : b.efficiency[metric];
    if (x !== null && y !== null && x > 0 && y > 0) differences.push(Math.log(y / x));
  }
  const better = differences.filter((d) => (rate ? d > 0 : d < 0)).length;
  const worse = differences.filter((d) => (rate ? d < 0 : d > 0)).length;
  const base = { contender, metric, tasks: differences.length, better, worse };
  if (differences.length === 0) return { ...base, effect: null, p: null };
  const toEffect = rate ? (estimate: number) => estimate : Math.exp;
  const statistic = rate ? mean : hodgesLehmann;
  const interval =
    differences.length >= 2
      ? percentileInterval(bootstrap(differences, statistic))
      : { low: null, high: null };
  return {
    ...base,
    effect: {
      estimate: toEffect(statistic(differences)),
      low: interval.low === null ? null : toEffect(interval.low),
      high: interval.high === null ? null : toEffect(interval.high),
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
  const observed = Math.abs(sum(values)) - 1e-12;
  if (values.length <= EXACT_LIMIT) {
    const permutations = 2 ** values.length;
    let extreme = 0;
    for (let mask = 0; mask < permutations; mask++) {
      let flipped = 0;
      for (let index = 0; index < values.length; index++)
        flipped += mask & (1 << index) ? -values[index]! : values[index]!;
      if (Math.abs(flipped) >= observed) extreme++;
    }
    return extreme / permutations;
  }
  const random = generator(0x5eed);
  let extreme = 0;
  for (let draw = 0; draw < BOOTSTRAP_RESAMPLES; draw++) {
    let flipped = 0;
    for (const value of values) flipped += random() < 0.5 ? -value : value;
    if (Math.abs(flipped) >= observed) extreme++;
  }
  return (extreme + 1) / (BOOTSTRAP_RESAMPLES + 1);
}

/** Median of all pairwise (Walsh) averages: the estimator that pairs with the signed-rank test. */
export function hodgesLehmann(values: readonly number[]): number {
  return quantile(walshAverages(values), 0.5)!;
}

/** Signed ranks of |d| with ties averaged; zeros keep rank 0 so the test ignores them. */
export function signedRanks(values: readonly number[]): number[] {
  const nonzero = values
    .map((value, index) => ({ value, index }))
    .filter((entry) => entry.value !== 0)
    .sort((a, b) => Math.abs(a.value) - Math.abs(b.value));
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

function bootstrap(values: readonly number[], statistic: (sample: readonly number[]) => number) {
  const random = generator(0xbe7c);
  const sample = values.map(() => 0);
  const estimates = Array.from({ length: BOOTSTRAP_RESAMPLES }, () => 0);
  for (let draw = 0; draw < BOOTSTRAP_RESAMPLES; draw++) {
    for (let index = 0; index < values.length; index++)
      sample[index] = values[Math.floor(random() * values.length)]!;
    estimates[draw] = statistic(sample);
  }
  return estimates.sort((a, b) => a - b);
}

function percentileInterval(sorted: readonly number[]) {
  return { low: quantile(sorted, 0.025, true), high: quantile(sorted, 0.975, true) };
}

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

function choose(n: number, r: number): number {
  if (r < 0 || r > n) return 0;
  let value = 1;
  for (let i = 0; i < r; i++) value = (value * (n - i)) / (i + 1);
  return value;
}

/** Per-task resolved and attempt counts, the input to pass@k and pass^k. */
export type AttemptCounts = readonly { readonly resolved: number; readonly attempts: number }[];

/** τ-bench's unbiased pass^k: the chance all `k` attempts pass, C(c, k) / C(n, k), averaged per task. */
export function passHatK(counts: AttemptCounts, k: number): number {
  return (
    sum(
      counts.map(({ resolved, attempts }) =>
        resolved < k ? 0 : choose(resolved, k) / choose(attempts, k),
      ),
    ) / counts.length
  );
}

/** Unbiased pass@k: the chance at least one of `k` attempts passes, 1 − C(n − c, k) / C(n, k), averaged per task. */
export function passAtK(counts: AttemptCounts, k: number): number {
  return (
    sum(
      counts.map(({ resolved, attempts }) => {
        const failed = attempts - resolved;
        return failed < k ? 1 : 1 - choose(failed, k) / choose(attempts, k);
      }),
    ) / counts.length
  );
}

const STUDENT_T_975: readonly number[] = [
  0, 12.7062, 4.3027, 3.1824, 2.7764, 2.5706, 2.4469, 2.3646, 2.306, 2.2622, 2.2281, 2.201, 2.1788,
  2.1604, 2.1448, 2.1314, 2.1199, 2.1098, 2.1009, 2.093, 2.086, 2.0796, 2.0739, 2.0687, 2.0639,
  2.0595, 2.0555, 2.0518, 2.0484, 2.0452, 2.0423,
];

function studentT975(df: number): number {
  if (df <= 30) return STUDENT_T_975[Math.max(1, Math.round(df))]!;
  const z = Z_975;
  return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df * df);
}

const WILCOXON_95_K_FROM_6: readonly number[] = [
  1, 3, 4, 6, 9, 11, 14, 18, 22, 26, 30, 35, 41, 47, 53,
];

/** Task-paired values; an interval needs this many shared tasks. */
export type TaskValues<T = number> = ReadonlyMap<string, T>;

function sharedTasks(row: TaskValues<unknown>, winner: TaskValues<unknown>): string[] | null {
  const tasks = [...row.keys()].filter((task) => winner.has(task)).sort();
  return tasks.length < MIN_INTERVAL_TASKS ? null : tasks;
}

export interface PairedTIntervalOptions {
  /** Multiplier applied to the mean per-task difference (1 for rates/averages, M for totals). */
  readonly scale?: number;
  /** Lower bound on the squared SE of the mean difference (e.g. Jeffreys within-task binomial variance). */
  readonly minVariance?: number;
  /** Optional [min, max] clamp (e.g. [-1, 1] for resolve-rate differences). */
  readonly clamp?: readonly [number, number];
}

/**
 * Two-sided 95% paired Student-t interval of `row - winner` over shared tasks (clustered SE
 * s_d / sqrt(M), exact t_{0.975, M-1}); null under five shared tasks. `minVariance` keeps
 * identical task differences from claiming zero width.
 */
export function pairedTInterval(
  row: TaskValues,
  winner: TaskValues,
  options: PairedTIntervalOptions = {},
): readonly [number, number] | null {
  const tasks = sharedTasks(row, winner);
  if (!tasks) return null;
  const m = tasks.length;
  const diffs = tasks.map((task) => row.get(task)! - winner.get(task)!);
  const meanDiff = sum(diffs) / m;
  const sampleVar = sum(diffs.map((d) => (d - meanDiff) ** 2)) / (m - 1);
  const seMean = Math.sqrt(Math.max(sampleVar / m, options.minVariance ?? 0));
  const scale = options.scale ?? 1;
  const half = studentT975(m - 1) * seMean * scale;
  const center = meanDiff * scale;
  const [low, high] = options.clamp ?? [-Infinity, Infinity];
  return [Math.max(low, center - half), Math.min(high, center + half)];
}

/** Resolved and clamped reward counts for one task. */
export interface ResolveCount {
  readonly resolved: number;
  readonly attempts: number;
  readonly rewardSum?: number;
}

/**
 * Paired 95% interval of resolve-rate differences: the paired t-interval with a Jeffreys-smoothed
 * within-task binomial variance floor, so boundary tasks (`0/n`, `n/n`) never claim zero uncertainty.
 */
export function pairedResolveInterval(
  row: TaskValues<ResolveCount>,
  winner: TaskValues<ResolveCount>,
): readonly [number, number] | null {
  const tasks = sharedTasks(row, winner);
  if (!tasks) return null;
  const rate = (count: ResolveCount) => (count.rewardSum ?? count.resolved) / count.attempts;
  const variance = (count: ResolveCount) => {
    const p = ((count.rewardSum ?? count.resolved) + 0.5) / (count.attempts + 1);
    return (p * (1 - p)) / count.attempts;
  };
  let withinVar = 0;
  for (const task of tasks) withinVar += variance(row.get(task)!) + variance(winner.get(task)!);
  const rates = (values: TaskValues<ResolveCount>) =>
    new Map(tasks.map((task) => [task, rate(values.get(task)!)]));
  return pairedTInterval(rates(row), rates(winner), {
    minVariance: withinVar / (tasks.length * tasks.length),
    clamp: [-1, 1],
  });
}

/**
 * Nonparametric 95% paired Wilcoxon signed-rank (Walsh-average) interval over shared tasks, immune
 * to single-task outliers; the paired t-interval at exactly five tasks, where exact Wilcoxon cannot
 * reach p < 0.0625.
 */
export function pairedWilcoxonInterval(
  row: TaskValues,
  winner: TaskValues,
): readonly [number, number] | null {
  const tasks = sharedTasks(row, winner);
  if (!tasks) return null;
  const m = tasks.length;
  if (m === 5) return pairedTInterval(row, winner);
  const walsh = walshAverages(tasks.map((task) => row.get(task)! - winner.get(task)!)).sort(
    (a, b) => a - b,
  );
  const k =
    WILCOXON_95_K_FROM_6[m - 6] ??
    Math.max(
      1,
      Math.floor((m * (m + 1)) / 4 - Z_975 * Math.sqrt((m * (m + 1) * (2 * m + 1)) / 24) + 0.5),
    );
  return [walsh[k - 1]!, walsh[walsh.length - k]!];
}
