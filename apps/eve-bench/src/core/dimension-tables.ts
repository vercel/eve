import {
  clampReward,
  median,
  nonnegative,
  pairedResolveInterval,
  pairedTInterval,
  pairedWilcoxonInterval,
  passAtK,
  passHatK,
  sum,
  type TaskValues,
} from "./comparison-statistics.ts";
import { isEfficiencySample, isMeasured } from "./measurement.ts";
import {
  compactCount,
  compactDuration,
  escapeReportText,
  markdownTable,
  MISSING,
} from "./report.ts";
import type { JobResult, TrialResult } from "./result.ts";
import { compact } from "./object.ts";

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

/** Δ of one column against a reference column, with its paired interval when there are enough tasks. */
export interface Versus {
  /** `±0` for no difference. */
  readonly delta: string;
  /** 95% paired confidence interval of Δ over tasks; absent under five shared tasks. */
  readonly interval?: string;
  /** The interval includes zero: this run cannot tell the two apart. */
  readonly tie: boolean;
}

export interface RankedColumn extends Versus {
  readonly column: ComparisonColumn;
  /** Statistical tier: 1 = top tier; exact and statistically indistinguishable rows share a position. */
  readonly position: number;
  readonly score: string;
  /** The reference row every Δ is measured against: first row in tier 1, exact ties going to current. */
  readonly winner: boolean;
  /** Correctness only, with `passK`: the chance at least one of k attempts at a task passes, averaged over tasks. */
  readonly passAt?: number;
  /** Correctness only, with `passK`: the chance all k attempts at a task pass, averaged over tasks. */
  readonly passHat?: number;
}

/** A live column against its own stored baseline, paired over the tasks both measured; Δ is live minus baseline. */
export interface BaselineComparison extends Versus {
  readonly column: ComparisonColumn;
  readonly baseline: ComparisonColumn;
  /** The live column's score over the pair's shared sample, which can differ from its ranking score. */
  readonly score: string;
  readonly baselineScore: string;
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

/** Caller-named contenders: only these rows (plus the dimension's leaders) are shown; absent ones are noted. */
export interface ContenderSelection {
  readonly columns: readonly ComparisonColumn[];
  /** Contender tokens that matched no column in this run, e.g. `eve@baseline` before a first publish. */
  readonly missing: readonly string[];
}

export interface TaskLoss {
  readonly task: string;
  /** Why the subject lost, naming the columns that beat it. */
  readonly reason: string;
}

interface Count {
  readonly resolved: number;
  readonly rewardSum: number;
  readonly attempts: number;
}

const code = (label: string) => `\`${escapeReportText(label, "markdown")}\``;
const percent = (part: number, whole: number) => Math.round((part / whole) * 100);
const attemptKey = (trial: TrialResult) => `${trial.task}\0${trial.attempt}`;
const taskOfKey = (key: string) => key.slice(0, key.lastIndexOf("\0"));
const trialsOf = (column: ComparisonColumn, task: string) =>
  column.result.trials.filter((trial) => trial.task === task);
const tasksOf = (columns: readonly ComparisonColumn[]) =>
  [...new Set(columns.flatMap((column) => column.result.trials.map((trial) => trial.task)))].sort();
const pooledRuns = (column: ComparisonColumn) =>
  Math.max(1, column.result.provenance?.pooledRuns?.length ?? 0);
const hasPartialCredit = (columns: readonly ComparisonColumn[]) =>
  columns.some((column) =>
    column.result.trials.some(
      (trial) => isMeasured(trial) && trial.reward! > 0 && trial.reward! < 1,
    ),
  );

const ranked = (column: ComparisonColumn) =>
  column.role === undefined || column.role === "current" || column.role === "live";

function measuredCount(trials: readonly TrialResult[], common?: ReadonlySet<string>): Count | null {
  const sample = trials.filter(
    (trial) => isMeasured(trial) && (!common || common.has(attemptKey(trial))),
  );
  return sample.length ? countOf(sample) : null;
}

const totalCount = (counts: readonly Count[]): Count => ({
  resolved: sum(counts.map((count) => count.resolved)),
  rewardSum: sum(counts.map((count) => count.rewardSum)),
  attempts: sum(counts.map((count) => count.attempts)),
});

function countOf(trials: readonly TrialResult[]): Count {
  return {
    resolved: trials.filter((trial) => trial.reward! >= 1).length,
    rewardSum: sum(trials.map((trial) => clampReward(trial.reward))),
    attempts: trials.length,
  };
}

const efficiencyTrials = (column: ComparisonColumn, task: string) => {
  const trials = trialsOf(column, task);
  return trials.length && trials.every(isEfficiencySample) ? trials : null;
};

function taskLatency(column: ComparisonColumn, task: string): number | null {
  const trials = efficiencyTrials(column, task);
  return trials && median(trials.map((trial) => trial.agent.durationMs).filter(nonnegative));
}

function taskTokens(column: ComparisonColumn, task: string): TokenTotals | null {
  const trials = efficiencyTrials(column, task);
  if (
    !trials?.every(
      (trial) => nonnegative(trial.usage?.inputTokens) && nonnegative(trial.usage?.outputTokens),
    )
  )
    return null;
  return {
    input: sum(trials.map((trial) => trial.usage!.inputTokens)) / pooledRuns(column),
    output: sum(trials.map((trial) => trial.usage!.outputTokens)) / pooledRuns(column),
  };
}

const tokenSum = (totals: TokenTotals | null) => totals && totals.input + totals.output;
const taskTokenSum = (column: ComparisonColumn, task: string) => tokenSum(taskTokens(column, task));

function commonMeasuredAttempts(columns: readonly ComparisonColumn[]): ReadonlySet<string> {
  const sets = columns
    .map((column) => new Set(column.result.trials.filter(isMeasured).map(attemptKey)))
    .filter((keys) => keys.size > 0);
  return new Set([...(sets[0] ?? [])].filter((key) => sets.every((keys) => keys.has(key))));
}

const allAttempts = (columns: readonly ComparisonColumn[]) =>
  new Set(columns.flatMap((column) => column.result.trials.map(attemptKey))).size;

const signed = (value: number, render: (magnitude: number) => string) =>
  value === 0 ? "±0" : `${value > 0 ? "+" : "-"}${render(Math.abs(value))}`;

/** `-10%` (that many fewer resolved than the winner), `±0` for the winner and ties. */
export const formatPercentDelta = (points: number) => signed(points, (value) => `${value}%`);

/** `+1m02s` (that much slower than the winner), rounding the magnitude so a half-second ties the same way on either side. */
export const formatDurationDelta = (ms: number) =>
  signed(Math.sign(ms) * Math.round(Math.abs(ms) / 1000), (seconds) =>
    compactDuration(seconds * 1000),
  );

const signedCount = (value: number) => signed(Math.round(value), compactCount);

/** `+1.3M↑ +111K↓` (that many more tokens than the winner per direction), `±0` when both are equal. */
export const formatTokenDelta = (input: number, output: number) =>
  input === 0 && output === 0 ? "±0" : `${signedCount(input)}↑ ${signedCount(output)}↓`;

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

interface Context {
  readonly columns: readonly ComparisonColumn[];
  readonly tasks: readonly string[];
  readonly notes: readonly string[];
  readonly pairByTask: boolean;
  readonly common: ReadonlySet<string>;
}

interface DimensionSpec<V, X> {
  readonly dimension: Dimension;
  readonly title: string;
  readonly higherIsBetter: boolean;
  readonly rank: (value: V) => number;
  readonly score: (value: V) => string;
  readonly delta: (value: V, reference: V) => string;
  readonly interval: (
    row: TaskValues<X>,
    reference: TaskValues<X>,
  ) => readonly [number, number] | null;
  readonly bound: (delta: number) => string;
  readonly measure: (context: Context) => DimensionData<V, X>;
}

interface DimensionData<V, X> {
  readonly values: ReadonlyMap<ComparisonColumn, V>;
  readonly perTask: (column: ComparisonColumn) => TaskValues<X>;
  readonly notes: string[];
  readonly commonTasks: number;
}

function correctnessSpec(partial: boolean): DimensionSpec<Count, Count> {
  const rate = (value: Count) =>
    percent(partial ? value.rewardSum : value.resolved, value.attempts);
  return {
    dimension: "resolved",
    title: "Correctness",
    higherIsBetter: true,
    rank: rate,
    score: (value) =>
      partial
        ? `${percent(value.rewardSum, value.attempts)}% (${value.resolved}/${value.attempts} full)`
        : `${value.resolved}/${value.attempts} (${percent(value.resolved, value.attempts)}%)`,
    delta: (value, reference) => formatPercentDelta(rate(value) - rate(reference)),
    interval: pairedResolveInterval,
    bound: (delta) => formatPercentDelta(Math.round(delta * 100)),
    measure: correctness,
  };
}

const LATENCY: DimensionSpec<number, number> = {
  dimension: "latency",
  title: "Latency",
  higherIsBetter: false,
  rank: (value) => value,
  score: compactDuration,
  delta: (value, reference) => formatDurationDelta(value - reference),
  interval: pairedWilcoxonInterval,
  bound: formatDurationDelta,
  measure: (context) =>
    efficiency(
      context,
      "latency",
      taskLatency,
      (value) => value,
      (values) => median(values)!,
    ),
};

const TOKENS: DimensionSpec<TokenTotals, number> = {
  dimension: "tokens",
  title: "Token usage",
  higherIsBetter: false,
  rank: (value) => value.input + value.output,
  score: tokenCell,
  delta: (value, reference) =>
    formatTokenDelta(value.input - reference.input, value.output - reference.output),
  interval: (row, reference) => pairedTInterval(row, reference, { scale: row.size }),
  bound: signedCount,
  measure: (context) =>
    efficiency(
      context,
      "tokens",
      taskTokens,
      (value) => value.input + value.output,
      (values) => ({
        input: sum(values.map((value) => value.input)),
        output: sum(values.map((value) => value.output)),
      }),
    ),
};

const METHODS: Record<Dimension, string> = {
  resolved: "paired t-interval over tasks with within-task binomial variance floor",
  latency: "paired Wilcoxon signed-rank interval over tasks",
  tokens: "paired t-interval over tasks on input + output",
};

const taskMap = <T>(tasks: readonly string[], value: (task: string) => T | null) =>
  new Map(
    tasks.flatMap((task) => {
      const measured = value(task);
      return measured === null ? [] : [[task, measured] as const];
    }),
  );

function correctness({
  columns,
  tasks,
  notes,
  pairByTask,
  common,
}: Context): DimensionData<Count, Count> {
  const shared = tasks.filter((task) =>
    columns.every((column) => measuredCount(trialsOf(column, task)) !== null),
  );
  const perTask = (column: ComparisonColumn) =>
    pairByTask
      ? taskMap(shared, (task) => measuredCount(trialsOf(column, task)))
      : taskMap(tasks, (task) => measuredCount(trialsOf(column, task), common));
  const total = allAttempts(columns);
  return {
    values: new Map(
      columns.flatMap((column) => {
        const value = pairByTask
          ? totalCount([...perTask(column).values()])
          : measuredCount(column.result.trials, common);
        return value && value.attempts > 0 ? [[column, value] as const] : [];
      }),
    ),
    perTask,
    notes: [
      ...(!pairByTask && common.size && common.size < total
        ? [`over ${common.size}/${total} task attempts all harnesses measured`]
        : []),
      ...notes,
    ],
    commonTasks: pairByTask ? shared.length : new Set([...common].map(taskOfKey)).size,
  };
}

function efficiency<V>(
  { columns, tasks, notes }: Context,
  noun: string,
  perTask: (column: ComparisonColumn, task: string) => V | null,
  scalar: (value: V) => number,
  aggregate: (values: V[]) => V,
): DimensionData<V, number> {
  const reporting = columns.filter((column) =>
    tasks.some((task) => perTask(column, task) !== null),
  );
  const common = tasks.filter((task) =>
    reporting.every((column) => perTask(column, task) !== null),
  );
  const silent = columns
    .filter((column) => !reporting.includes(column))
    .map((column) => code(column.label));
  return {
    values: new Map(
      common.length
        ? reporting.map((column) => [
            column,
            aggregate(common.map((task) => perTask(column, task)!)),
          ])
        : [],
    ),
    perTask: (column) => taskMap(common, (task) => scalar(perTask(column, task)!)),
    notes: [
      ...(reporting.length && common.length < tasks.length
        ? [`over ${common.length}/${tasks.length} tasks all harnesses completed`]
        : []),
      ...(silent.length
        ? [`${silent.join(", ")} ${silent.length === 1 ? "reports" : "report"} no ${noun}`]
        : []),
      ...notes,
    ],
    commonTasks: common.length,
  };
}

interface Measure extends Omit<DimensionRanking, "rows" | "baselines" | "passK"> {
  readonly columns: readonly ComparisonColumn[];
  readonly positions: ReadonlyMap<ComparisonColumn, number>;
  readonly score: (column: ComparisonColumn) => string;
  readonly compare: (column: ComparisonColumn, reference: ComparisonColumn) => Versus;
}

function measure<V, X>(spec: DimensionSpec<V, X>, context: Context): Measure {
  const data = spec.measure(context);
  const columns = [...data.values.keys()];
  const value = (column: ComparisonColumn) => data.values.get(column)!;
  return {
    dimension: spec.dimension,
    title: spec.title,
    notes: data.notes,
    commonTasks: data.commonTasks,
    totalTasks: context.tasks.length,
    columns,
    positions: rankPositions(columns, (column) => spec.rank(value(column)), spec.higherIsBetter),
    score: (column) => spec.score(value(column)),
    compare: (column, reference) => {
      const bounds = spec.interval(data.perTask(column), data.perTask(reference));
      return compact({
        delta: spec.delta(value(column), value(reference)),
        interval: bounds ? `${spec.bound(bounds[0])} to ${spec.bound(bounds[1])}` : undefined,
        tie: bounds !== null && bounds[0] <= 0 && bounds[1] >= 0,
      });
    },
  };
}

function measureDimensions(
  columns: readonly ComparisonColumn[],
  notes: readonly string[],
  pairByTask: boolean,
): { measures: Measure[]; common: ReadonlySet<string> } {
  const context = {
    columns,
    tasks: tasksOf(columns),
    notes,
    pairByTask,
    common: commonMeasuredAttempts(columns),
  };
  return {
    common: context.common,
    measures: [
      measure(correctnessSpec(hasPartialCredit(columns)), context),
      measure(LATENCY, context),
      measure(TOKENS, context),
    ],
  };
}

function rank(measure: Measure, baselines: BaselineComparison[]): DimensionRanking {
  const { positions } = measure;
  const currentFirst = (column: ComparisonColumn) => (column.role === "current" ? 0 : 1);
  const ordered = [...measure.columns].sort(
    (a, b) => positions.get(a)! - positions.get(b)! || currentFirst(a) - currentFirst(b),
  );
  const leader = ordered[0];
  let tier = 1;
  let anchor = leader!;
  const rows = ordered.map((column): RankedColumn => {
    if (
      column !== anchor &&
      positions.get(column) !== positions.get(anchor) &&
      !measure.compare(column, anchor).tie
    ) {
      tier += 1;
      anchor = column;
    }
    return {
      column,
      position: tier,
      score: measure.score(column),
      winner: column === leader,
      ...(column === leader ? { delta: "±0", tie: false } : measure.compare(column, leader!)),
    };
  });
  const { dimension, title, notes, commonTasks, totalTasks } = measure;
  return { dimension, title, rows, baselines, notes, commonTasks, totalTasks };
}

function withPassMetrics(ranking: DimensionRanking, common: ReadonlySet<string>): DimensionRanking {
  const counts = new Map(
    ranking.rows.map((row) => [
      row,
      tasksOf([row.column]).flatMap(
        (task) => measuredCount(trialsOf(row.column, task), common) ?? [],
      ),
    ]),
  );
  const attempts = [...counts.values()].flat().map((count) => count.attempts);
  const k = attempts.length ? Math.min(...attempts) : 0;
  if (k < 2) return ranking;
  return {
    ...ranking,
    passK: k,
    rows: ranking.rows.map((row) => ({
      ...row,
      passAt: passAtK(counts.get(row)!, k),
      passHat: passHatK(counts.get(row)!, k),
    })),
  };
}

/**
 * Rankings per dimension over the columns this run measured, plus each of those columns against
 * its own stored baseline, measured as a pair by task so pooled multi-run baselines use every
 * stored trial without shrinking live peers' sample.
 */
export function rankDimensions(shown: readonly ComparisonColumn[]): DimensionRanking[] {
  const columns = shown.filter(ranked);
  const stored = shown.filter((column) => column.role === "store");
  const storedNote = stored.length
    ? [
        `${stored.map((column) => code(column.label)).join(", ")} ${stored.length === 1 ? "is" : "are"} from an earlier run and not ranked`,
      ]
    : [];
  const { measures, common } = measureDimensions(columns, storedNote, false);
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
    rank(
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
  return [withPassMetrics(rankings[0]!, common), ...rankings.slice(1)];
}

const withNotes = (table: string, notes: readonly string[]) =>
  notes.length ? `${table}\n\n_${notes.join("; ")}_` : table;
const versusCells = (row: Versus) => [
  row.tie ? `${row.delta} (tie)` : row.delta,
  row.interval ?? MISSING,
];
const ordinal = (position: number) =>
  `${position}${position % 100 >= 11 && position % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][position % 10] ?? "th")}`;
const percentCell = (value: number | undefined) =>
  value === undefined ? MISSING : `${Math.round(value * 100)}%`;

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
  if (!rows.length) return withNotes("No data.", notes);
  const soleWinner = ranking.rows.filter((row) => row.position === 1).length === 1;
  if (rows.some((row) => row.interval)) {
    notes.push(
      `95% CI: ${METHODS[ranking.dimension]}, among this run's harnesses only; tie: the interval includes ±0, so tied rows share a position`,
    );
  }
  const pass = ranking.passK;
  const label = (row: RankedColumn) => {
    const tags = [
      ...(row.column.role === "current" ? ["Current"] : []),
      ...(row.winner && soleWinner ? ["Winner"] : []),
    ];
    return `${code(row.column.label)}${tags.length ? ` (${tags.join(", ")})` : ""}`;
  };
  const table = markdownTable(
    [
      "Harness",
      "Position",
      "Score",
      ...(pass ? [`pass@${pass}`, `pass^${pass}`] : []),
      "Δ",
      "95% CI",
    ],
    rows.map((row) => [
      label(row),
      ordinal(row.position),
      row.score,
      ...(pass ? [percentCell(row.passAt), percentCell(row.passHat)] : []),
      ...versusCells(row),
    ]),
  );
  return withNotes(table, notes);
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
    ...(rows.some((row) => row.interval)
      ? [
          `95% CI: ${METHODS[ranking.dimension]}; tie: the interval includes ±0, so this run cannot separate the harness from its baseline`,
        ]
      : []),
  ];
  const table = markdownTable(
    ["Harness", "Score", "Own baseline", "Baseline score", "Δ", "95% CI"],
    rows.map((row) => [
      code(row.column.label),
      row.score,
      code(row.baseline.label),
      row.baselineScore,
      ...versusCells(row),
    ]),
  );
  return withNotes(table, notes);
}

interface Cell {
  readonly text: string;
  /** What the bold best cell compares; a gap (`null`) never wins. */
  readonly value: number | null;
}

const cellOf = <T>(
  value: T | null,
  text: (value: T) => string,
  score: (value: T) => number | null,
): Cell =>
  value === null ? { text: MISSING, value: null } : { text: text(value), value: score(value) };

/**
 * Three Markdown tables — Correctness, Latency, Tokens — with one column per harness and one row
 * per task plus a closing total/median row; the best cell of every row is bold.
 */
export function renderDimensionTables(
  columns: readonly ComparisonColumn[],
): Record<Dimension, string> {
  const escape = (value: string) => escapeReportText(value, "markdown");
  const tasks = tasksOf(columns);
  const table = (
    cell: (column: ComparisonColumn, task: string) => Cell,
    totalLabel: string,
    total: (column: ComparisonColumn) => Cell,
    lowerIsBetter: boolean,
  ) => {
    const row = (label: string, cells: readonly Cell[]) => {
      const values = cells.flatMap((entry) => (entry.value === null ? [] : [entry.value]));
      const best = lowerIsBetter ? Math.min(...values) : Math.max(...values);
      return [
        label,
        ...cells.map((entry) => (entry.value === best ? `**${entry.text}**` : entry.text)),
      ];
    };
    return markdownTable(
      ["Task", ...columns.map((column) => escape(column.label))],
      [
        ...tasks.map((task) =>
          row(
            escape(task),
            columns.map((column) => cell(column, task)),
          ),
        ),
        row(totalLabel, columns.map(total)),
      ],
    );
  };

  const partial = hasPartialCredit(columns);
  const countCell = (count: Count | null) =>
    cellOf(
      count,
      (value) =>
        partial
          ? `${percent(value.rewardSum, value.attempts)}% (${value.resolved}/${value.attempts})`
          : `${value.resolved}/${value.attempts}`,
      (value) => (partial ? value.rewardSum : value.resolved) / value.attempts,
    );
  const rankedColumns = columns.filter(ranked);
  const common = commonMeasuredAttempts(rankedColumns);
  const commonTasks = new Set([...common].map(taskOfKey));
  const rankedAttempts = allAttempts(rankedColumns);
  const durationCell = (value: number | null) => cellOf(value, compactDuration, (ms) => ms);

  return {
    resolved: table(
      (column, task) => countCell(measuredCount(trialsOf(column, task))),
      common.size < rankedAttempts
        ? `Total over ${common.size}/${rankedAttempts} shared attempts`
        : "Total",
      (column) =>
        countCell(
          pooledRuns(column) > 1
            ? measuredCount(column.result.trials.filter((trial) => commonTasks.has(trial.task)))
            : measuredCount(column.result.trials, common),
        ),
      false,
    ),
    latency: table(
      (column, task) => durationCell(taskLatency(column, task)),
      "Median",
      (column) => durationCell(median(tasks.flatMap((task) => taskLatency(column, task) ?? []))),
      true,
    ),
    tokens: table(
      (column, task) => {
        const trials = trialsOf(column, task).filter(isEfficiencySample);
        const input = median(trials.map((trial) => trial.usage?.inputTokens).filter(nonnegative));
        const output = median(trials.map((trial) => trial.usage?.outputTokens).filter(nonnegative));
        const compact = (value: number | null) => (value === null ? MISSING : compactCount(value));
        return input === null && output === null
          ? { text: MISSING, value: null }
          : {
              text: `${compact(input)}↑ ${compact(output)}↓`,
              value: input === null || output === null ? null : input + output,
            };
      },
      "Total",
      (column) => {
        const samples = column.result.trials.filter(isEfficiencySample);
        const inputs = samples.map((trial) => trial.usage?.inputTokens).filter(nonnegative);
        const outputs = samples.map((trial) => trial.usage?.outputTokens).filter(nonnegative);
        if (!inputs.length && !outputs.length) return { text: MISSING, value: null };
        const covered = Math.min(inputs.length, outputs.length);
        const trials = column.result.trials.length;
        const totals = {
          input: sum(inputs) / pooledRuns(column),
          output: sum(outputs) / pooledRuns(column),
        };
        return {
          text: `${tokenCell(totals)}${covered === trials ? "" : ` (${covered}/${trials} trials)`}`,
          value: covered === trials ? totals.input + totals.output : null,
        };
      },
      true,
    ),
  };
}

/**
 * `## <Dimension>` sections: the ranking table, the own-baseline table when there is one, then the
 * full per-task table inside a collapsible block.
 */
export function renderDimensionSections(columns: readonly ComparisonColumn[]): string {
  const tables = renderDimensionTables(columns);
  return rankDimensions(columns)
    .map((ranking) => {
      const baseline = renderBaselineTable(ranking);
      return [
        `## ${ranking.title}`,
        "",
        renderRankingTable(ranking),
        "",
        ...(baseline ? [baseline, ""] : []),
        "<details><summary>All harnesses and tasks</summary>",
        "",
        tables[ranking.dimension],
        "",
        "</details>",
      ].join("\n");
    })
    .join("\n\n");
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
  const others = candidates.filter(
    (column) =>
      ranked(column) ||
      (column.role === "baseline" && column.result.harness === subject.result.harness),
  );
  const measuredKeys = (column: ComparisonColumn) =>
    new Set(column.result.trials.filter(isMeasured).map(attemptKey));
  const mine = measuredKeys(subject);
  const shared = new Map(
    others.map((other) => [
      other,
      new Set([...measuredKeys(other)].filter((key) => mine.has(key))),
    ]),
  );
  const rates = (other: ComparisonColumn, task: string) => {
    const common = other.role === "baseline" ? undefined : shared.get(other);
    const a = measuredCount(trialsOf(subject, task), common);
    const b = measuredCount(trialsOf(other, task), common);
    return a && b ? ([a.rewardSum / a.attempts, b.rewardSum / b.attempts] as const) : null;
  };
  const named = (columns: readonly ComparisonColumn[]) =>
    columns.map((column) => column.label).join(", ");
  return tasksOf([subject]).flatMap((task): TaskLoss[] => {
    const outscored = others.filter((other) => {
      const pair = rates(other, task);
      return pair !== null && pair[1] > pair[0];
    });
    if (outscored.length) return [{ task, reason: `lost to ${named(outscored)}` }];
    const latency = taskLatency(subject, task);
    const tokens = taskTokenSum(subject, task);
    if (latency === null || tokens === null) return [];
    const dominating = others.filter((other) => {
      const pair = rates(other, task);
      const otherLatency = taskLatency(other, task);
      const otherTokens = taskTokenSum(other, task);
      return (
        pair !== null &&
        pair[1] === pair[0] &&
        otherLatency !== null &&
        otherTokens !== null &&
        otherLatency < latency &&
        otherTokens < tokens
      );
    });
    return dominating.length
      ? [{ task, reason: `slower and more tokens than ${named(dominating)}` }]
      : [];
  });
}
