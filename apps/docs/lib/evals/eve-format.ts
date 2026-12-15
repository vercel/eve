import type {
  EveDatasetResults,
  EveHarnessScore,
  EveModelResults,
  EveTaskCell,
  EveTaskRow,
} from "./eve-results";
import type { BenchmarkRow } from "./results";

const FAMILY_ORDER = ["openai", "anthropic", "google"];

const FAMILY_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  google: "Google",
  openai: "OpenAI",
};

const REFERENCE_HARNESSES = new Set(["eve", "eve-code"]);

/** Upstream repositories for datasets whose tasks each live in their own directory. */
const DATASET_TASK_SOURCES: Record<string, { repo: string; dir: string }> = {
  "deepswe-lean": { repo: "https://github.com/datacurve-ai/deep-swe", dir: "tasks" },
};

/**
 * Returns a function that links a task to its upstream source at the pinned
 * dataset commit, or null when the dataset has no known upstream.
 */
export const taskUrlBuilder = (
  dataset: EveModelResults["dataset"],
): ((task: string) => string) | null => {
  const source = DATASET_TASK_SOURCES[dataset.name];
  if (!source || !dataset.commit) return null;
  const base = `${source.repo}/tree/${dataset.commit}/${source.dir}`;
  return (task) => `${base}/${encodeURIComponent(task)}`;
};

const MIN_PAIRED_TASKS = 5;

const T_CRIT_95: readonly number[] = [
  Number.NaN,
  12.706,
  4.303,
  3.182,
  2.776,
  2.571,
  2.447,
  2.365,
  2.306,
  2.262,
  2.228,
  2.201,
  2.179,
  2.16,
  2.145,
  2.131,
  2.12,
  2.11,
  2.101,
  2.093,
  2.086,
  2.08,
  2.074,
  2.069,
  2.064,
  2.06,
  2.056,
  2.052,
  2.048,
  2.045,
  2.042,
];

function tCritical95(df: number): number {
  if (df <= 0) return Number.POSITIVE_INFINITY;
  if (df < T_CRIT_95.length) return T_CRIT_95[df]!;
  return 1.95996 + 2.37227 / df + 2.8225 / (df * df);
}

/**
 * Paired Student-t 95% confidence interval for the mean per-task resolve-rate difference
 * (contender - anchor) with a Jeffreys-smoothed within-task binomial variance floor,
 * matching eve-bench's pairedResolveInterval.
 */
export function pairedResolveInterval(
  anchorCells: readonly EveTaskCell[],
  contenderCells: readonly EveTaskCell[],
): { low: number; high: number } | null {
  const m = Math.min(anchorCells.length, contenderCells.length);
  if (m < MIN_PAIRED_TASKS) return null;
  const diffs: number[] = [];
  let withinVarSum = 0;
  for (let i = 0; i < m; i += 1) {
    const a = anchorCells[i]!;
    const b = contenderCells[i]!;
    if (!(a.attempts > 0) || !(b.attempts > 0)) continue;
    const pa = a.resolved / a.attempts;
    const pb = b.resolved / b.attempts;
    diffs.push(pb - pa);
    const pHatA = (a.resolved + 0.5) / (a.attempts + 1);
    const pHatB = (b.resolved + 0.5) / (b.attempts + 1);
    withinVarSum += (pHatA * (1 - pHatA)) / a.attempts + (pHatB * (1 - pHatB)) / b.attempts;
  }
  const n = diffs.length;
  if (n < MIN_PAIRED_TASKS) return null;
  const meanDiff = diffs.reduce((sum, d) => sum + d, 0) / n;
  const ss = diffs.reduce((sum, d) => sum + (d - meanDiff) ** 2, 0);
  const sampleVarMean = ss / (n * (n - 1));
  const withinVarMean = withinVarSum / (n * n);
  const se = Math.sqrt(Math.max(sampleVarMean, withinVarMean));
  const half = tCritical95(n - 1) * se;
  return { low: meanDiff - half, high: meanDiff + half };
}

export interface TieredHarness {
  score: EveHarnessScore;
  /** Dense statistical tier (1 = top tier); harnesses statistically tied with the tier anchor share a tier. */
  tier: number;
  /** True when two or more harnesses share this statistical tier. */
  tied: boolean;
}

export function formatOrdinal(rank: number): string {
  const mod100 = rank % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
  switch (rank % 10) {
    case 1:
      return `${rank}st`;
    case 2:
      return `${rank}nd`;
    case 3:
      return `${rank}rd`;
    default:
      return `${rank}th`;
  }
}

export function formatTierPosition(tier: number, tied: boolean): string {
  return `${formatOrdinal(tier)}${tied ? " (tie)" : ""}`;
}

export function passAnyStats(
  score: EveHarnessScore,
  taskMatrix: readonly EveTaskRow[],
): { tasks: number | null; rate: number | null } {
  if (score.passAnyRate != null) {
    return { tasks: score.passAnyTasks ?? null, rate: score.passAnyRate };
  }
  if (taskMatrix.length === 0) return { tasks: null, rate: null };
  let passed = 0;
  let total = 0;
  for (const row of taskMatrix) {
    const cell = row.cells[score.harness];
    if (!cell || !(cell.attempts > 0)) continue;
    total += 1;
    if (cell.resolved > 0) passed += 1;
  }
  if (total === 0) return { tasks: null, rate: null };
  return { tasks: passed, rate: passed / total };
}

function isStatisticallyTied(
  anchor: EveHarnessScore,
  contender: EveHarnessScore,
  taskMatrix: readonly EveTaskRow[],
): boolean {
  if (anchor.resolveRate.estimate === contender.resolveRate.estimate) return true;
  if (taskMatrix.length >= MIN_PAIRED_TASKS) {
    const anchorCells: EveTaskCell[] = [];
    const contenderCells: EveTaskCell[] = [];
    for (const row of taskMatrix) {
      const a = row.cells[anchor.harness];
      const b = row.cells[contender.harness];
      if (a && b && a.attempts > 0 && b.attempts > 0) {
        anchorCells.push(a);
        contenderCells.push(b);
      }
    }
    const interval = pairedResolveInterval(anchorCells, contenderCells);
    if (interval) return interval.low <= 0 && interval.high >= 0;
  }
  return (
    contender.resolveRate.high >= anchor.resolveRate.low &&
    anchor.resolveRate.high >= contender.resolveRate.low
  );
}

/**
 * Groups ranked harnesses into statistical tiers so point-estimate differences within the paired
 * 95% interval share a tier rather than splitting into noisy ordinal ranks.
 */
export function tieredHarnesses(results: EveModelResults): TieredHarness[] {
  const ranked = rankedHarnesses(results);
  if (ranked.length === 0) return [];
  const tiers: { score: EveHarnessScore; tier: number }[] = [];
  let currentTier = 1;
  let anchor = ranked[0]!;
  tiers.push({ score: anchor, tier: currentTier });
  for (let i = 1; i < ranked.length; i += 1) {
    const candidate = ranked[i]!;
    if (!isStatisticallyTied(anchor, candidate, results.taskMatrix)) {
      currentTier += 1;
      anchor = candidate;
    }
    tiers.push({ score: candidate, tier: currentTier });
  }
  const counts = new Map<number, number>();
  for (const entry of tiers) {
    counts.set(entry.tier, (counts.get(entry.tier) ?? 0) + 1);
  }
  return tiers.map((entry) => ({
    score: entry.score,
    tier: entry.tier,
    tied: (counts.get(entry.tier) ?? 0) > 1,
  }));
}

export function isReferenceHarness(harness: string): boolean {
  return REFERENCE_HARNESSES.has(harness);
}

export function orderedModels(results: EveDatasetResults): EveModelResults[] {
  return Object.values(results.models).sort((left, right) => {
    const leftIndex = FAMILY_ORDER.indexOf(left.family);
    const rightIndex = FAMILY_ORDER.indexOf(right.family);
    if (leftIndex !== -1 || rightIndex !== -1) {
      if (leftIndex === -1) return 1;
      if (rightIndex === -1) return -1;
      return leftIndex - rightIndex;
    }
    return left.family.localeCompare(right.family);
  });
}

/** Ranks by resolve rate, then by median latency, matching eve-bench's correctness-first order. */
export function rankedHarnesses(results: EveModelResults): EveHarnessScore[] {
  return [...results.harnesses].sort(
    (left, right) =>
      right.resolveRate.estimate - left.resolveRate.estimate ||
      left.latencyP50Ms - right.latencyP50Ms,
  );
}

export function modelFamilyLabel(family: string): string {
  return FAMILY_LABELS[family.toLowerCase()] ?? family;
}

export function modelShortName(modelId: string): string {
  return modelId.split("/").at(-1) ?? modelId;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const totalSeconds = ms / 1000;
  if (totalSeconds < 10) return `${totalSeconds.toFixed(1)}s`;
  const roundedSeconds = Math.round(totalSeconds);
  const minutes = Math.floor(roundedSeconds / 60);
  const seconds = roundedSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens == null || !Number.isFinite(tokens)) return "—";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}K`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatPercent(rate: number | null | undefined, decimals = 0): string {
  if (rate == null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(decimals)}%`;
}

export function formatUsd(amount: number | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return "—";
  return `$${amount.toFixed(2)}`;
}

export function formatMedianCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatSignedDelta(value: number, unit: string): string {
  const rounded = Math.round(value);
  if (rounded === 0) return `±0${unit}`;
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}${unit}`;
}

export function renderModelMarkdown(
  modelResults: EveModelResults,
  includeTaskMatrix = false,
): string {
  const passHeader = `pass@${modelResults.attempts} / pass^${modelResults.attempts}`;
  const tiered = tieredHarnesses(modelResults);
  const ranked = tiered.map((entry) => entry.score);
  const rows = tiered.map(({ score: h, tier, tied }) => {
    const label = h.version ? `\`${h.harness}@${h.version}\`` : `\`${h.harness}\``;
    const position = formatTierPosition(tier, tied);
    const resolved = `${formatPercent(h.resolveRate.estimate)} (${h.resolved}/${h.attempts})`;
    const ci = `${formatPercent(h.resolveRate.low)}–${formatPercent(h.resolveRate.high)}`;
    const passAny = passAnyStats(h, modelResults.taskMatrix);
    const passSummary = `${formatPercent(passAny.rate)} / ${formatPercent(h.passAllRate)}`;
    const latency = `${formatDurationMs(h.latencyP50Ms)} / ${formatDurationMs(h.latencyP90Ms)}`;
    const tokens = `${formatTokens(h.inputTokens)} / ${formatTokens(h.outputTokens)}`;
    const cache = formatPercent(h.cachedShare, 1);
    const stepOne = formatTokens(h.overhead?.firstStepInputTokens ?? null);
    const stepsTools =
      h.overhead?.modelStepsMedian != null || h.overhead?.toolCallsMedian != null
        ? `${formatMedianCount(h.overhead?.modelStepsMedian ?? null)} / ${formatMedianCount(h.overhead?.toolCallsMedian ?? null)}`
        : "—";
    const cost =
      h.costUsd != null
        ? h.costPerResolvedUsd != null
          ? `${formatUsd(h.costUsd)} (${formatUsd(h.costPerResolvedUsd)}/res)`
          : formatUsd(h.costUsd)
        : "—";
    return `| ${label} | ${position} | ${resolved} | ${ci} | ${passSummary} | ${latency} | ${tokens} | ${cache} | ${stepOne} | ${stepsTools} | ${cost} |`;
  });

  const heading = `### ${modelFamilyLabel(modelResults.family)} (\`${modelResults.model.id}\`)`;
  const datasetLabel = `${modelResults.dataset.name}@${modelResults.dataset.version}`;
  const meta = `${datasetLabel} · ${modelResults.tasks} tasks × ${modelResults.attempts} attempts${modelResults.reasoning ? `, reasoning: ${modelResults.reasoning}` : ""}. Snapshot updated ${modelResults.generatedAt.slice(0, 10)}.`;

  const lines = [
    heading,
    "",
    meta,
    "",
    `| Harness | Tier | Resolved | 95% interval | ${passHeader} | Latency (p50 / p90) | Tokens (in / out) | Cache hit | Step 1 prompt | Steps / tools | Cost |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
  ];

  if (includeTaskMatrix && modelResults.taskMatrix.length > 0) {
    const harnessOrder = ranked.map((h) => h.harness);
    const header = `| Task | ${harnessOrder.map((h) => `\`${h}\``).join(" | ")} |`;
    const sep = `| --- | ${harnessOrder.map(() => "---").join(" | ")} |`;
    const taskRows = modelResults.taskMatrix.map((row) => {
      const cols = harnessOrder.map((h) => {
        const cell = row.cells[h];
        return cell ? `${cell.resolved}/${cell.attempts}` : "—";
      });
      return `| \`${row.task}\` | ${cols.join(" | ")} |`;
    });
    lines.push(
      "",
      `#### Per-task pass rate — ${modelFamilyLabel(modelResults.family)} (\`${modelShortName(modelResults.model.id)}\`)`,
      "",
      header,
      sep,
      ...taskRows,
    );
  }

  return lines.join("\n");
}

export function renderBenchmarkMarkdown(
  results: EveDatasetResults | undefined,
  dataset: string,
): string {
  if (!results) return `No published ${dataset} results yet.`;
  const models = orderedModels(results);
  if (models.length === 0) return `No published ${dataset} results yet.`;
  return models.map((modelResults) => renderModelMarkdown(modelResults, false)).join("\n\n");
}

export function renderBenchmarksPageMarkdown(
  harnessDataset: EveDatasetResults | undefined,
  authoringRows: BenchmarkRow[],
  authoringPublishedAt: string | null,
): string {
  const models = harnessDataset ? orderedModels(harnessDataset) : [];
  const datasetTitle = models[0]
    ? `\`${models[0].dataset.name}@${models[0].dataset.version}\``
    : "`deepswe-lean`";

  const sections: string[] = [
    "# eve Benchmarks",
    "",
    "Baseline performance of stock `eve` compared against peer coding agent harnesses on identical tasks, models, and Vercel Sandbox environments, followed by eve project authoring benchmarks.",
    "",
    `## Harness Benchmarks (${datasetTitle})`,
    "",
    models.length > 0
      ? models.map((modelResults) => renderModelMarkdown(modelResults, true)).join("\n\n")
      : "No published harness results yet.",
  ];

  if (authoringRows.length > 0) {
    const sorted = [...authoringRows].sort(
      (left, right) =>
        (right.guidedSuccessRate ?? -1) - (left.guidedSuccessRate ?? -1) ||
        left.modelDisplayName.localeCompare(right.modelDisplayName),
    );
    const fmtRate = (v: number | null) => (v === null ? "—" : `${Math.round(v)}%`);
    const rows = sorted.map(
      (r) =>
        `| ${r.modelDisplayName} | ${r.harness} | ${formatDurationMs(r.averageDurationMs)} | ${formatUsd(r.averageEstimatedListCostUsd)} | ${fmtRate(r.baselineSuccessRate)} | ${fmtRate(r.guidedSuccessRate)} |`,
    );
    sections.push(
      "",
      "## Authoring Benchmarks",
      "",
      `Coding agents creating and changing eve projects with and without generated \`AGENTS.md\` guidance.${authoringPublishedAt ? ` Snapshot updated ${authoringPublishedAt.slice(0, 10)}.` : ""}`,
      "",
      "| Model | Harness | Duration | Cost | Success rate | With AGENTS.md |",
      "| --- | --- | --- | --- | --- | --- |",
      ...rows,
    );
  }

  return `${sections.join("\n")}\n`;
}
