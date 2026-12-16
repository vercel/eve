import { escapeReportText, renderReportTable } from "./report.ts";
import {
  MIN_INTERVAL_TASKS,
  summarizeComparison,
  type ComparisonMetric,
  type ComparisonSummary,
  type TaskCell,
} from "./comparison-statistics.ts";
import type { JobResult } from "./result.ts";
import { modelVersionKey } from "./model-version.ts";
import { contenderModels, describeEve, describeModels, modelIssues } from "./recorded-models.ts";
import { HARNESSES } from "./harness-names.ts";
import { renderCompactionTable } from "./compaction.ts";
import { isMeasured } from "./measurement.ts";
import { MAX_REFERENCE_HARNESSES } from "./result-store.ts";

export interface HarnessComparison {
  readonly results: readonly JobResult[];
  /** Controls and identities match, so the results can be compared at all. */
  readonly compatible: boolean;
  /** Every trial is a measured outcome; refusals, crashes, and missing rewards are gaps. */
  readonly complete: boolean;
  /** Control and identity problems, followed by measurement gaps. */
  readonly issues: string[];
}

export type HarnessComparisonFormat = "console" | "markdown" | "json";

const executionControls = ["attempts", "nativeBuild", "topology", "snapshot", "vcpus"] as const;
const datasetControls = ["name", "version", "commit"] as const;

/**
 * The most jobs one comparison takes: a run's live harnesses (every listed name, profiled peers
 * included) plus the store references it loads alongside them.
 */
export const MAX_COMPARED_JOBS = HARNESSES.length + MAX_REFERENCE_HARNESSES;

export function compareHarnesses(results: readonly JobResult[]): HarnessComparison {
  const issues: string[] = [];
  const gaps: string[] = [];
  if (results.length < 2 || results.length > MAX_COMPARED_JOBS)
    issues.push(
      `Comparison requires 2..${MAX_COMPARED_JOBS} jobs with distinct harness identities.`,
    );
  const contenders = new Set<string>();
  const base = results[0];
  for (const result of results) {
    const issue = (message: string) => {
      issues.push(`${result.job} (${result.harness}): ${message}`);
    };
    const gap = (message: string) => {
      gaps.push(`${result.job} (${result.harness}): ${message}`);
    };
    if (!text(result.job)) issue("missing job identity.");
    if (!text(result.harness)) issue("missing harness identity.");
    if (!text(result.model)) issue("missing model identity.");
    const contender = contenderIdentity(result);
    if (contenders.has(contender))
      issue("duplicate harness identity (harness, agent source, and harness settings).");
    contenders.add(contender);
    for (const key of datasetControls) {
      if (!text(result.dataset?.[key])) issue(`missing dataset.${key}.`);
      if (base && result.dataset?.[key] !== base.dataset?.[key])
        issue(`dataset.${key} mismatch with ${base.job}.`);
    }
    if (base && result.model !== base.model) issue(`model mismatch with ${base.job}.`);
    if (
      base &&
      modelVersionKey(result.provenance?.modelVersion) !==
        modelVersionKey(base.provenance?.modelVersion)
    )
      issue(`model version mismatch with ${base.job}.`);

    const provenance = result.provenance;
    if (!provenance) issue("missing provenance.");
    // Peers are different harnesses, so only shared controls gate the comparison. Source, runner,
    // and run references are optional here (the store requires them when publishing); when
    // present they must be well-formed because the rendering links to them.
    for (const key of ["runner", "source"] as const) {
      const reference = provenance?.[key];
      if (reference && (!text(reference.repository) || !text(reference.revision)))
        issue(`invalid ${key} repository/revision provenance.`);
    }
    if (provenance?.source && !text(provenance.source.path))
      issue("invalid source path provenance.");
    const run = provenance?.run;
    if (
      run &&
      (!text(run.repository) || !text(run.id) || !positiveInteger(run.attempt) || !runUrl(run.url))
    ) {
      issue("invalid run provenance (repository, id, attempt, HTTP(S) URL required).");
    }
    if (!record(provenance?.harness) || Object.keys(provenance.harness).length === 0) {
      issue("missing harness bundle provenance.");
    }
    const subjectEve = provenance?.subjectEve;
    if (
      subjectEve !== undefined &&
      (!record(subjectEve) ||
        !text(subjectEve.spec) ||
        (subjectEve.sha256 !== undefined && !text(subjectEve.sha256)))
    ) {
      issue("invalid subjectEve provenance.");
    }
    if (base && subjectEveIdentity(result) !== subjectEveIdentity(base)) {
      issue(`subjectEve mismatch with ${base.job}.`);
    }
    const execution = provenance?.execution;
    if (!positiveInteger(execution?.attempts)) issue("missing or invalid execution.attempts.");
    if (!positiveInteger(execution?.concurrency))
      issue("missing or invalid execution.concurrency.");
    if (typeof execution?.nativeBuild !== "boolean")
      issue("missing or invalid execution.nativeBuild.");
    if (!text(execution?.topology)) issue("missing or invalid execution.topology.");
    if (typeof execution?.snapshot !== "boolean") issue("missing or invalid execution.snapshot.");
    if (!positiveInteger(execution?.vcpus)) issue("missing or invalid execution.vcpus.");
    for (const key of executionControls) {
      if (base && execution?.[key] !== base.provenance?.execution?.[key])
        issue(`execution.${key} mismatch with ${base.job}.`);
    }

    const verifiers = record(provenance?.verifiers) ? provenance.verifiers : {};
    const tasks = Object.keys(verifiers).sort();
    if (tasks.length === 0 || tasks.some((task) => !text(task) || !text(verifiers[task]))) {
      issue("missing or invalid verifier hashes.");
    }
    if (base && verifierIdentity(result) !== verifierIdentity(base))
      issue(`verifier hashes/task coverage mismatch with ${base.job}.`);
    const attemptsByTask = new Map<string, Set<number>>();
    if (result.trials.length === 0) issue("empty trials; task/attempt coverage is incomplete.");
    for (const trial of result.trials) {
      const label = `${trial.task} attempt ${trial.attempt}`;
      if (!text(trial.task) || !Object.hasOwn(verifiers, trial.task))
        issue(`${label}: missing task verifier provenance.`);
      if (trial.harness !== result.harness)
        issue(`${label}: trial harness identity mismatch with job.`);
      if (trial.model !== result.model) issue(`${label}: trial model identity mismatch with job.`);
      if (!positiveInteger(trial.attempt) || (execution && trial.attempt > execution.attempts))
        issue(`${label}: invalid attempt identity.`);
      const attempts = attemptsByTask.get(trial.task) ?? new Set<number>();
      if (attempts.has(trial.attempt)) issue(`${label}: duplicate task/attempt.`);
      attempts.add(trial.attempt);
      attemptsByTask.set(trial.task, attempts);
      if (!isMeasured(trial)) {
        if (trial.agent?.status === "skipped")
          gap(`${label}: agent skipped; not a valid measured outcome.`);
        if (typeof trial.reward !== "number" || !Number.isFinite(trial.reward))
          gap(`${label}: incomplete or invalid reward.`);
        else if (trial.agent?.status === "failed")
          gap(`${label}: agent failed before any model call; not a valid measured outcome.`);
      }
    }
    for (const task of tasks) {
      if (attemptsByTask.get(task)?.size !== execution?.attempts)
        issue(`${task}: incomplete task/attempt coverage.`);
    }
    if (base && trialCoverage(result) !== trialCoverage(base))
      issue(`task/attempt coverage mismatch with ${base.job}.`);
  }
  // eve contenders are scored by the same runner; the turn-boundary rules they
  // record must agree, or one side counted a delegated turn as answered earlier than the other.
  const protocolBase = results.find(
    (result) => result.provenance?.harnessSettings?.runnerProtocol !== undefined,
  );
  for (const result of results) {
    const protocol = result.provenance?.harnessSettings?.runnerProtocol;
    if (
      protocolBase &&
      protocol !== undefined &&
      protocol !== protocolBase.provenance?.harnessSettings?.runnerProtocol
    )
      issues.push(
        `${result.job} (${result.harness}): harnessSettings.runnerProtocol mismatch with ${protocolBase.job}.`,
      );
  }
  // A shared `none` label says nothing about what ran; the recorded step models are the control.
  for (const { job, message } of modelIssues(results)) {
    const result = results.find((candidate) => candidate.job === job);
    issues.push(`${job} (${result?.harness ?? "—"}): ${message}`);
  }
  return {
    results,
    compatible: issues.length === 0,
    complete: gaps.length === 0,
    issues: [...issues, ...gaps],
  };
}

export function renderHarnessComparison(
  comparison: HarnessComparison,
  format: HarnessComparisonFormat,
  labels?: readonly string[],
): string {
  // A saved compatibility flag is not evidence; retain the canonical jobs and recheck them.
  const checked = compareHarnesses(comparison.results);
  // The offline comparison stays strict: an unmeasured trial must never read as a measured zero.
  const usable = checked.compatible && checked.complete;
  const names = checked.results.map(
    (result, index) => labels?.[index] ?? result.contender ?? result.harness,
  );
  if (format === "json") {
    const summary = usable ? { summary: summarizeComparison(checked.results, names) } : {};
    return `${JSON.stringify({ ...checked, ...summary }, null, 2)}\n`;
  }
  const escape = (value: string) => escapeReportText(value, format);
  const heading = (value: string, level: number) =>
    `${format === "markdown" ? `${"#".repeat(level)} ` : ""}${escape(value)}`;
  const lines = [
    heading("Harness comparison", 1),
    "",
    usable
      ? "Compatible controls."
      : checked.compatible
        ? "INCOMPLETE — controls match, but unmeasured trials leave gaps; comparative metrics withheld."
        : "INCOMPATIBLE — comparative metrics withheld.",
    "",
  ];
  if (!usable) {
    lines.push(...checked.issues.map((issue) => `- ${escape(issue)}`), "");
  }
  const models = [...new Set(checked.results.map((result) => result.model))];
  const datasets = [
    ...new Set(
      checked.results.map(
        (result) =>
          `${result.dataset?.name ?? "—"}@${result.dataset?.version ?? "—"} (commit ${result.dataset?.commit ?? "—"})`,
      ),
    ),
  ];
  const authored = models.length === 1 && models[0] === "none";
  lines.push(
    escape(
      `Model: ${authored ? "none requested; each agent ran its authored models (see Contenders)" : models.join(" | ") || "—"}`,
    ),
    escape(`Dataset: ${datasets.join(" | ") || "—"}`),
    "",
  );
  const contenders = renderReportTable(
    ["Contender", "Recorded models", "Installed eve", "Source"],
    checked.results.map((result, index) => {
      const source = result.provenance?.source;
      return [
        names[index]!,
        describeModels(contenderModels(result)),
        describeEve(result),
        source ? `${source.path}@${source.revision.slice(0, 12)}` : "—",
      ];
    }),
    format,
    4,
  );
  const provenance = checked.results.map((result, index) => {
    const source = result.provenance?.source;
    const runner = result.provenance?.runner;
    const run = result.provenance?.run;
    return `- ${escape(
      `${(labels?.[index] ?? result.contender) ? `Contender: ${names[index]} | ` : ""}Harness: ${result.harness} | Job: ${result.job} | Source: ${source?.repository ?? "—"}@${source?.revision ?? "—"}:${source?.path ?? "—"} | Runner: ${runner?.repository ?? "—"}@${runner?.revision ?? "—"} | Run: ${run?.url ?? "—"} (${run?.repository ?? "—"} #${run?.id ?? "—"}, attempt ${run?.attempt ?? "—"})`,
    )}`;
  });
  if (!usable) {
    if (checked.results.length > 0)
      lines.push(
        heading("Contenders", 2),
        "",
        contenders,
        "",
        heading("Provenance", 2),
        "",
        ...provenance,
        "",
      );
    return `${lines.join("\n")}\n`;
  }
  // Details stay one click away in Markdown; a terminal has no disclosure widget, so it prints them.
  const collapsible = (title: string, body: readonly string[]) =>
    format === "markdown"
      ? ["<details>", `<summary>${escape(title)}</summary>`, "", ...body, "", "</details>", ""]
      : [heading(title, 2), "", ...body, ""];
  const summary = summarizeComparison(checked.results, names);
  lines.push(...renderMetricTables(summary, format, heading, escape));
  const compaction = renderCompactionTable(
    checked.results.map((result, index) => ({ label: names[index]!, result })),
    format,
  );
  if (compaction) lines.push(heading("Compaction", 2), "", compaction, "");
  for (const [index, result] of checked.results.entries()) {
    const score = summary.scores[index]!;
    lines.push(
      ...collapsible(
        `${names[index]}: ${score.resolved}/${score.attempts} resolved, ${usd(score.costUsd)}, ${tokens(score.inputTokens)} input tokens`,
        renderTrials(result, format, escape),
      ),
    );
  }
  lines.push(
    ...collapsible("Contenders and provenance", [contenders, "", ...provenance]),
    ...collapsible(
      "Method",
      [
        `The task is the unit of analysis: attempts of one task share most of their variance, so contenders are paired by task. 95% confidence intervals require at least ${MIN_INTERVAL_TASKS} shared tasks: paired Student-t with a Jeffreys within-task binomial variance floor for resolve rate, and exact Wilcoxon signed-rank (Walsh-average) intervals for cost, token, and latency ratios (paired Student-t at five tasks). P-values are two-sided, exact up to 16 differing tasks, and Holm-adjusted across contenders for each metric. Intervals are not adjusted, and with few differing tasks even a consistent gap cannot reach significance (five tasks give at best p = 0.0625 before adjustment).`,
        "Resolved compares the mean per-task difference in resolved share; an agent failure after a model call counts as unresolved. Cost and input tokens compare the mean per completed or timed-out attempt within each task, and latency the median agent duration of those attempts per task (excluding sandbox setup and grading), so a fast crash never reads as efficient; their effect is the Hodges–Lehmann estimate of the per-task ratio with a Wilcoxon signed-rank p-value, so one outlying task cannot dominate. Tasks where either side recorded zero are left out of a ratio.",
        "Cost and tokens are the agent model usage recorded for each trial; grading is excluded. Totals are spend over every attempt; the median per trial and the vs baseline effect use completed and timed-out attempts only.",
      ].map((note) => `- ${escape(note)}`),
    ),
  );
  return `${lines.join("\n")}\n`;
}

function renderMetricTables(
  summary: ComparisonSummary,
  format: "console" | "markdown",
  heading: (value: string, level: number) => string,
  escape: (value: string) => string,
): string[] {
  const { baseline, contenders, scores, effects, tasks } = summary;
  const attempts = scores[0]!.attempts / Math.max(1, tasks.length);
  const versus = (metric: ComparisonMetric) => [
    `vs ${baseline}`,
    "baseline",
    ...contenders.slice(1).map((contender) => {
      const effect = effects.find((row) => row.contender === contender && row.metric === metric);
      if (!effect?.effect) return "—";
      const show = metric === "resolveRate" ? points : ratio;
      const bound = (value: number) =>
        metric === "resolveRate" ? (100 * value).toFixed(1).replace("-", "−") : value.toFixed(2);
      const interval =
        effect.effect.low === null || effect.effect.high === null
          ? ""
          : ` [${bound(effect.effect.low)}, ${bound(effect.effect.high)}]`;
      return `${show(effect.effect.estimate)}${interval}, p ${pValue(effect.adjustedP)}, ${effect.verdict}`;
    }),
  ];
  const table = (
    title: string,
    cell: (value: TaskCell) => string,
    footer: readonly (readonly string[])[],
    note?: string,
  ) => [
    heading(title, 2),
    "",
    renderReportTable(
      ["Task", ...contenders],
      [...tasks.map((row) => [row.task, ...row.cells.map(cell)]), ...footer],
      format,
    ),
    "",
    ...(note ? [escape(note), ""] : []),
  ];
  const shared = tasks.filter((row) => row.spread !== "mixed");
  // A share of total cost needs every contender's cost; an unknown cost is not a zero.
  const costKnown = scores.every((row) => row.costUsd !== null);
  const sharedCost = costKnown
    ? shared.reduce(
        (sum, row) =>
          sum + row.cells.reduce((cost, cell) => cost + cell.costUsd! * cell.attempts, 0),
        0,
      )
    : null;
  const totalCost = costKnown ? scores.reduce((sum, row) => sum + row.costUsd!, 0) : null;
  const total = (value: TaskCell, read: (cell: TaskCell) => number | null) => {
    const perAttempt = read(value);
    return perAttempt === null ? null : perAttempt * value.attempts;
  };
  return [
    escape(
      `${contenders.length} contenders × ${tasks.length} tasks × ${formatCount(attempts)} attempts. Each vs ${baseline} row is the effect paired by task, its 95% interval, the Holm-adjusted p-value, and the verdict at p < 0.05.`,
    ),
    "",
    ...table(
      "Resolved",
      (value) => `${value.resolved}/${value.attempts}`,
      [
        [
          "Total",
          ...scores.map(
            (row) => `${row.resolved}/${row.attempts} (${percent(row.resolveRate.estimate)})`,
          ),
        ],
        versus("resolveRate"),
      ],
      shared.length > 0
        ? `${shared.length} of ${tasks.length} tasks gave every contender the same outcome on every attempt${sharedCost !== null && totalCost !== null && totalCost > 0 ? ` (${percent(sharedCost / totalCost)} of total cost)` : ""}.`
        : undefined,
    ),
    ...table(
      "Cost (USD)",
      (value) =>
        `${usd(total(value, (cell) => cell.costUsd))} (${usd(value.medianCostUsd)} median/trial)`,
      [
        ["Total", ...scores.map((row) => usd(row.costUsd))],
        ["Median/trial", ...scores.map((row) => usd(row.medianCostUsd))],
        ["Per resolved", ...scores.map((row) => usd(row.costPerResolvedUsd))],
        versus("costUsd"),
      ],
      "Task cells show total cost (median per completed or timed-out trial); Median/trial pools completed and timed-out trials across tasks.",
    ),
    ...table("Input tokens", (value) => tokens(total(value, (cell) => cell.inputTokens)), [
      ["Total", ...scores.map((row) => tokens(row.inputTokens))],
      [
        "Cached",
        ...scores.map((row) => (row.cachedShare === null ? "—" : percent(row.cachedShare))),
      ],
      versus("inputTokens"),
    ]),
    ...table("Output tokens", (value) => tokens(total(value, (cell) => cell.outputTokens)), [
      ["Total", ...scores.map((row) => tokens(row.outputTokens))],
    ]),
    ...table("Latency (median)", (value) => seconds(value.latencyMs), [
      ["All trials", ...scores.map((row) => seconds(row.latencyP50Ms))],
      ["p90", ...scores.map((row) => seconds(row.latencyP90Ms))],
      versus("latencyMs"),
    ]),
  ];
}

function renderTrials(
  result: JobResult,
  format: "console" | "markdown",
  escape: (value: string) => string,
): string[] {
  const trials = [...result.trials].sort((a, b) =>
    a.task === b.task ? a.attempt - b.attempt : a.task < b.task ? -1 : 1,
  );
  const measured = (value: number | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const run = result.provenance?.run?.url;
  return [
    ...(run ? [escape(`Run: ${run}`), ""] : []),
    renderReportTable(
      [
        "Task",
        "Attempt",
        "Resolved",
        "Cost",
        "Input tokens",
        "Output tokens",
        "Latency",
        "Grader feedback",
      ],
      trials.map((trial) => {
        const resolved = typeof trial.reward === "number" && trial.reward >= 1;
        const feedback = resolved
          ? ""
          : (trial.feedback ?? trial.error ?? "").replaceAll(/\s+/gu, " ").trim();
        return [
          trial.task,
          String(trial.attempt),
          resolved
            ? "yes"
            : trial.reward === 0 || trial.reward === null
              ? "no"
              : trial.reward.toFixed(2),
          usd(measured(trial.usage?.costUsd)),
          tokens(measured(trial.usage?.inputTokens)),
          tokens(measured(trial.usage?.outputTokens)),
          seconds(trial.agent?.status === "skipped" ? null : measured(trial.agent?.durationMs)),
          feedback.length > 240 ? `${feedback.slice(0, 239)}…` : feedback,
        ];
      }),
      format,
      [0, 7],
    ),
  ];
}

function usd(value: number | null): string {
  if (value === null) return "—";
  return value < 0.1 && value > 0 ? `$${value.toFixed(3)}` : `$${value.toFixed(2)}`;
}

function tokens(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1e6) return `${(value / 1e6).toFixed(value >= 1e7 ? 1 : 2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(value >= 1e5 ? 0 : 1)}k`;
  return formatCount(value);
}

function seconds(value: number | null): string {
  if (value === null) return "—";
  return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}s`;
}

function percent(value: number): string {
  return `${(100 * value).toFixed(0)}%`;
}

function points(value: number): string {
  const rounded = (100 * value).toFixed(1);
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${rounded.replace("-", "")} pp`;
}

function ratio(value: number): string {
  return `${value.toFixed(value >= 10 ? 1 : 2)}×`;
}

function pValue(value: number | null): string {
  if (value === null) return "—";
  return value < 0.001 ? "<0.001" : value.toFixed(3);
}

function formatCount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * One harness can be several contenders: the same eve harness running different agents, or one
 * agent with different declared settings (such as `agent-env`). Only a repeat of all three is a
 * duplicate.
 */
function contenderIdentity(result: JobResult): string {
  const source = result.provenance?.source;
  const settings = result.provenance?.harnessSettings ?? {};
  return JSON.stringify([
    result.harness,
    result.contender ?? null,
    source?.repository ?? null,
    source?.path ?? null,
    Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runUrl(value: unknown): boolean {
  // oxlint-disable-next-line no-control-regex
  if (!text(value) || /[\s\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

function subjectEveIdentity(result: JobResult): string {
  const subjectEve = result.provenance?.subjectEve;
  return JSON.stringify(subjectEve ? [subjectEve.spec, subjectEve.sha256 ?? null] : null);
}

function verifierIdentity(result: JobResult): string {
  return JSON.stringify(
    Object.entries(result.provenance?.verifiers ?? {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  );
}

function trialCoverage(result: JobResult): string {
  return JSON.stringify(
    result.trials.map((trial) => JSON.stringify([trial.task, trial.attempt])).sort(),
  );
}
