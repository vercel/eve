// Compact PR comment for a benchmark report: header table, one ranking table per dimension with the
// full per-task tables collapsed, compared inputs, diagnostics with ready-to-run commands, and a
// link back to the run. report.md (the job summary) shares every renderer used here.
import {
  rankDimensions,
  renderBaselineTable,
  renderDimensionTables,
  renderRankingTable,
  taskLosses,
} from "../src/core/dimension-tables.ts";
import { formatModelVersion } from "../src/core/model-version.ts";
import { renderCompactionTable } from "../src/core/compaction.ts";
import { renderOverheadTable } from "../src/core/overhead.ts";
import { escapeReportText } from "../src/core/report.ts";
import { summarizeWorkerFailure } from "../src/core/worker-failure.ts";
import { EVE_FAMILY, isEveFamily } from "../src/core/harness-names.ts";

export { EVE_FAMILY };
/** GitHub rejects issue comments above this many characters. */
export const MAX_COMMENT_CHARS = 65_536;

/**
 * @typedef {import("../src/core/dimension-tables.ts").ComparisonColumn} ComparisonColumn
 * @typedef {import("../src/core/result.ts").JobResult} JobResult
 * @typedef {import("../src/core/model-version.ts").ModelVersion} ModelVersion
 * @typedef {{
 *   readonly harness?: string;
 *   readonly task: string;
 *   readonly attempt: number;
 * }} TrialIdentity
 * @typedef {{
 *   harness: string;
 *   task: string;
 *   attempt: number;
 *   status: string;
 *   files?: readonly string[];
 *   directory?: string | null;
 *   error?: string | null;
 *   note?: string | null;
 * }} DiagnosticEntry
 * @typedef {{
 *   readonly harness: string;
 *   readonly status: string;
 *   readonly reason?: string | null;
 *   readonly job?: string | null;
 * }} StoreReferenceStatus
 * @typedef {{
 *   readonly status?: string;
 *   readonly harnesses?: readonly string[];
 *   readonly results?: Readonly<Record<string, JobResult | undefined>>;
 *   readonly assessments?: Readonly<Record<string, { readonly status?: string; readonly baseline?: JobResult | null } | undefined>>;
 *   readonly comparison?: {
 *     readonly compatible: boolean;
 *     readonly references: readonly StoreReferenceStatus[];
 *     readonly comparison?: {
 *       readonly compatible: boolean;
 *       readonly complete?: boolean;
 *       readonly results: readonly JobResult[];
 *     } | null;
 *   } | null;
 *   readonly manifest?: {
 *     readonly model?: string;
 *     readonly modelVersion?: ModelVersion | null;
 *     readonly contenders?: readonly string[];
 *     readonly source?: { readonly revision?: string } | null;
 *   } | null;
 *   readonly investigate?: { readonly command?: string; readonly url?: string | null } | null;
 *   readonly diagnostics?: readonly DiagnosticEntry[];
 *   readonly issues?: readonly string[];
 * }} BenchmarkReport
 */

/**
 * `harness/task#attempt` when a run mixes harnesses, else `task#attempt`.
 * @param {TrialIdentity} trial
 * @param {boolean | undefined} multiHarness
 */
export function trialName(trial, multiHarness) {
  return `${multiHarness && trial.harness ? `${trial.harness}/` : ""}${trial.task}#${trial.attempt}`;
}

/** @param {unknown} value */
export function escape(value) {
  return escapeReportText(String(value), "markdown");
}

/**
 * Only http(s) URLs become links; anything else is not rendered as a destination.
 * @param {string} url
 */
export function safeUrl(url) {
  try {
    const parsed = new URL(url);
    if (["https:", "http:"].includes(parsed.protocol)) {
      return parsed.href.replaceAll(/[()<>\\[\]`]/gu, (character) =>
        encodeURIComponent(character).replaceAll("(", "%28").replaceAll(")", "%29"),
      );
    }
  } catch {}
  return null;
}

/**
 * @param {string} label
 * @param {string} url
 */
export function link(label, url) {
  const href = safeUrl(url);
  return href ? `[${label}](${href})` : `${label} unavailable`;
}

/**
 * Every compared column with its display label: live harnesses first (eve-family as
 * `<harness>@<ref7>`, marked current), then store references `<harness> (store)`, then each
 * comparable same-harness baseline as `<harness>@<baseline ref7>`.
 * @param {BenchmarkReport} report
 * @returns {ComparisonColumn[]}
 */
export function comparisonColumns(report) {
  const harnessList = report.harnesses ?? [];
  const ref7 = report.manifest?.source?.revision?.slice(0, 7);
  /** @type {ComparisonColumn[]} */
  const columns = [];
  for (const harness of harnessList) {
    const result = report.results?.[harness];
    if (!result) continue;
    const tagged = isEveFamily(harness) && ref7 ? `${harness}@${ref7}` : harness;
    columns.push({ label: tagged, result, role: tagged === harness ? "live" : "current" });
  }
  const compared = report.comparison;
  if (compared?.comparison?.compatible)
    for (const result of compared.comparison.results)
      if (!harnessList.includes(result.harness))
        columns.push({ label: `${result.harness} (store)`, result, role: "store" });
  for (const harness of harnessList) {
    const assessment = report.assessments?.[harness];
    if (assessment?.status !== "comparable" || !assessment.baseline) continue;
    const revision = assessment.baseline.provenance?.source?.revision;
    const runs = assessment.baseline.provenance?.pooledRuns?.length ?? 0;
    const suffix = runs > 1 ? ` (${runs} runs)` : "";
    columns.push({
      label: `${harness}@${revision ? revision.slice(0, 7) : "baseline"}${suffix}`,
      result: assessment.baseline,
      role: "baseline",
    });
  }
  return columns;
}

/**
 * Contender suffix → the column roles it selects. The one vocabulary: `parseContenders` accepts
 * exactly these suffixes, and a bare `<harness>` means `head`.
 * @type {Readonly<Record<"head" | "baseline" | "store", readonly ("current" | "live" | "baseline" | "store")[]>>}
 */
export const CONTENDER_ROLES = Object.freeze({
  head: ["current", "live"],
  baseline: ["baseline"],
  store: ["store"],
});

/**
 * Resolves the caller's contender tokens to columns: `<harness>@head` and bare `<harness>` are
 * the live column, `@baseline` its stored baseline, `@store` its store reference. Unmatched
 * tokens are reported so the comment can say they were not in this run.
 * @param {readonly ComparisonColumn[]} columns
 * @param {readonly string[] | undefined} contenders
 */
export function contenderSelection(columns, contenders) {
  if (!contenders?.length) return undefined;
  /** @type {ComparisonColumn[]} */
  const selected = [];
  /** @type {string[]} */
  const missing = [];
  for (const token of contenders) {
    const [harness, suffix = "head"] = token.split("@");
    const roles =
      suffix === "head" || suffix === "baseline" || suffix === "store"
        ? CONTENDER_ROLES[suffix]
        : undefined;
    const column = roles
      ? columns.find(
          (candidate) =>
            candidate.result.harness === harness && roles.includes(candidate.role ?? "live"),
        )
      : undefined;
    if (column) {
      if (!selected.includes(column)) selected.push(column);
    } else missing.push(token);
  }
  return { columns: selected, missing };
}

/**
 * Whether the dimension sections may be rendered: something to compare and no incompatibility.
 * @param {BenchmarkReport} report
 * @param {readonly ComparisonColumn[]} columns
 */
export function comparable(report, columns) {
  return columns.length > 0 && (!report.comparison || report.comparison.compatible);
}

/**
 * Diagnostics for the report: every unmeasured or zero-reward trial, plus tasks the tested
 * revision's eve-family harnesses lost to another column this run measured or to their own baseline. A loss on a trial that is already
 * listed is added to its status instead of repeated.
 * @param {readonly DiagnosticEntry[]} entries
 * @param {readonly ComparisonColumn[]} columns
 * @returns {DiagnosticEntry[]}
 */
export function diagnosticEntries(entries, columns) {
  const listed = entries.map((entry) => ({ ...entry }));
  for (const subject of columns.filter((column) => column.role === "current")) {
    const others = columns.filter((column) => column !== subject);
    for (const loss of taskLosses(subject, others)) {
      const harness = subject.result.harness;
      const existing = listed.find(
        (entry) => entry.harness === harness && entry.task === loss.task,
      );
      if (existing) existing.status = `${existing.status}; ${loss.reason}`;
      else
        listed.push({
          harness,
          task: loss.task,
          attempt: 1,
          status: loss.reason,
          files: [],
          directory: null,
          error: null,
          note: null,
        });
    }
  }
  return listed;
}

/**
 * `eve-bench trials logs <run url or output dir> --harness … --task … [--attempt n]`.
 * @param {BenchmarkReport} report
 * @param {DiagnosticEntry} entry
 */
export function investigateCommand(report, entry) {
  const flags = `--harness ${entry.harness} --task ${entry.task}${entry.attempt !== 1 ? ` --attempt ${entry.attempt}` : ""}`;
  return `${report.investigate?.command ?? "eve-bench trials logs <output-dir>"} ${flags}`;
}

/**
 * One diagnostics bullet: name and status, optional detail lines, then the command in a fenced block.
 * @param {BenchmarkReport} report
 * @param {DiagnosticEntry} entry
 * @param {boolean} multiHarness
 */
export function renderDiagnosticEntry(report, entry, multiHarness) {
  const lines = [`- ${escape(trialName(entry, multiHarness))} (${escape(entry.status)}):`];
  for (const detail of [
    entry.error && `Error: ${entry.error}`,
    entry.note,
    !entry.files?.length && entry.directory && "No logs captured.",
  ].filter(Boolean)) {
    lines.push(`    ${escape(detail)}`);
  }
  lines.push("    ```", `    ${investigateCommand(report, entry)}`, "    ```");
  return lines.join("\n");
}

/** Only live harnesses can make a run incompatible; stored inputs that do not match are dropped. */
export const LIVE_INCOMPATIBLE =
  "INCOMPATIBLE: the live harnesses do not share controls; comparative metrics withheld.";

/**
 * One store reference: loaded with its job, or why it was left out of the comparison.
 * @param {StoreReferenceStatus} reference
 */
export function referenceLine(reference) {
  const job = reference.job ? ` (${escape(reference.job)})` : "";
  return reference.status === "loaded"
    ? `- ${escape(reference.harness)} (store): loaded${job}`
    : `- ${escape(reference.harness)} (store): ${escape(reference.status)}${job}, not compared: ${escape(reference.reason ?? "unknown")}`;
}

/**
 * The requested model as both the comment and the job summary name it.
 * @param {BenchmarkReport} report
 * @param {JobResult | undefined} first
 */
export function modelLabel(report, first) {
  const model = first?.model ?? report.manifest?.model;
  if (model === "none") return "none requested; each agent ran its authored models";
  return formatModelVersion(report.manifest?.modelVersion ?? undefined, model ?? "—");
}

/**
 * `## Compared inputs` body: store references and how the comparison went.
 * @param {BenchmarkReport} report
 * @returns {string[]}
 */
export function renderComparedInputs(report) {
  const compared = report.comparison;
  if (!compared) return [];
  const lines = ["## Compared inputs", ""];
  if (compared.references.length) lines.push(...compared.references.map(referenceLine));
  if (!compared.compatible) lines.push(LIVE_INCOMPATIBLE);
  else if (compared.comparison && !compared.comparison.complete)
    lines.push(
      "INCOMPLETE: controls match, but some trials are unmeasured (refused, crashed before any model call, or unscored). They are shown as —, and correctness ranks only the task attempts every harness measured.",
    );
  else if (!compared.references.some((reference) => reference.status === "loaded"))
    lines.push("- live harnesses only");
  return lines;
}

/**
 * Status callout for the comment: only failures are worth a line.
 * @param {BenchmarkReport} report
 */
export function statusLine(report) {
  if (!report.status || !["incomplete", "incompatible"].includes(report.status)) return null;
  const label = report.status === "incomplete" ? "Incomplete" : "Incompatible";
  // The cause, not its "missing measurement" consequences: a harness that failed to prepare names its error.
  const issue = failureCause(report)?.split("\n")[0];
  return `> ⚠️ ${label}${issue ? `: ${escape(issue)}` : ""}`;
}

/**
 * Whether the run failed before any live harness recorded a trial.
 * @param {BenchmarkReport} report
 */
export function failedBeforeTrials(report) {
  return (report.harnesses ?? []).every((harness) => !report.results?.[harness]?.trials?.length);
}

/**
 * The PR comment's and job summary's whole result body for a run that failed before its trials:
 * empty result tables would read as a benchmark outcome, so both state only the failure and why.
 * `null` when the run recorded any trial.
 * @param {BenchmarkReport} report
 */
export function failureSection(report) {
  if (!failedBeforeTrials(report)) return null;
  const cause = failureCause(report);
  return [
    "> ❌ Failed: no trial produced a result.",
    ...(cause ? ["", "```text", cause, "```"] : []),
  ];
}

// Harness names, including older results named `eve@<version>` or `<agent>[KEY=value,...]`.
const MISSING_MEASUREMENT = /^[\w.@[\]=,-]+: missing measurement /u;
const MAX_FAILURE_CAUSE_CHARS = 2_000;

/** Where Node's uncaught-error dump starts on an issue's first line (`…: file:///x.ts:315`). */
const SOURCE_LOCATION = /:?\s*(?:file:\/\/\/|\/)\S+:\d+(?::\d+)?$/u;

/**
 * The run's own failure, not the per-trial "missing measurement" consequences of it (the first
 * of those when nothing else was recorded). An uncaught Node error keeps its `<harness>: <step>`
 * prefix and only the thrown message.
 * @param {BenchmarkReport} report
 */
function failureCause(report) {
  const issue =
    (report.issues ?? []).find((candidate) => !MISSING_MEASUREMENT.test(candidate)) ??
    report.issues?.[0];
  if (!issue) return null;
  const [first = "", ...rest] = issue.split("\n");
  const location = first.search(SOURCE_LOCATION);
  const text = (
    rest.length === 0
      ? first
      : location >= 0
        ? `${first.slice(0, location)}: ${summarizeWorkerFailure(rest.join("\n"))}`
        : summarizeWorkerFailure(issue)
  )
    .trim()
    .replaceAll("```", "'''");
  return text.length > MAX_FAILURE_CAUSE_CHARS
    ? `${text.slice(0, MAX_FAILURE_CAUSE_CHARS - 1)}…`
    : text;
}

/** @param {BenchmarkReport} report */
function runUrl(report) {
  const firstHarness = report.harnesses?.[0];
  const first = firstHarness ? report.results?.[firstHarness] : undefined;
  return first?.provenance?.run?.url ?? report.investigate?.url ?? null;
}

/** @param {BenchmarkReport} report */
export function commentMarkdown(report) {
  const harnessList = report.harnesses ?? [];
  const firstHarness = harnessList[0];
  const first = firstHarness ? report.results?.[firstHarness] : undefined;
  const dataset = first?.dataset;
  const columns = comparisonColumns(report);
  const url = runUrl(report);
  /** @param {unknown} value */
  const code = (value) => `\`${escape(value)}\``;
  const lines = [
    "# eve benchmark",
    "",
    "| Model | Dataset | Harnesses | Source |",
    "|--|--|--|--|",
    `| ${code(modelLabel(report, first))} | ${code(`${dataset?.name ?? "—"}@${dataset?.version ?? "—"}`)} | ${(columns.length ? columns : harnessList.map((harness) => ({ label: harness }))).map((column) => code(column.label)).join(", ") || "—"} | ${url ? link("Run", url) : "—"} |`,
  ];
  const footer = url ? ["", `<sub>More details on the ${link("workflow run", url)}</sub>`] : [];
  const failure = failureSection(report);
  if (failure) return `${[...lines, "", ...failure, ...footer].join("\n")}\n`;
  const status = statusLine(report);
  if (status) lines.push("", status);
  if (comparable(report, columns)) {
    const tables = renderDimensionTables(columns);
    // The caller names the contenders; the job summary (report.md) still lists every row.
    const selection = contenderSelection(columns, report.manifest?.contenders);
    lines.push("", "# Results");
    for (const ranking of rankDimensions(columns)) {
      lines.push("", `## ${ranking.title}`, "", renderRankingTable(ranking, selection));
      const baselines = renderBaselineTable(ranking, selection);
      if (baselines) lines.push("", baselines);
      lines.push(
        "",
        "<details><summary>All harnesses and tasks</summary>",
        "",
        tables[ranking.dimension],
        "",
        "</details>",
      );
    }
    // Every column, even with contenders: overhead has no winner, and the point is the cross-harness view.
    const overhead = renderOverheadTable(columns);
    if (overhead) lines.push("", "## Overhead", "", overhead);
    const compaction = renderCompactionTable(columns);
    if (compaction) lines.push("", "## Compaction", "", compaction);
  }
  const compared = renderComparedInputs(report);
  if (compared.length) lines.push("", ...compared);
  const diagnostics = diagnosticEntries(report.diagnostics ?? [], columns);
  if (diagnostics.length) {
    const noun = diagnostics.length === 1 ? "trial" : "trials";
    lines.push(
      "",
      "## Diagnostics",
      "",
      `<details><summary>${diagnostics.length} ${noun} to inspect</summary>`,
      "",
    );
    const closing = ["", "</details>"];
    const budget =
      MAX_COMMENT_CHARS -
      lines.join("\n").length -
      closing.join("\n").length -
      footer.join("\n").length -
      200;
    let used = 0;
    const rendered = [];
    for (const [index, entry] of diagnostics.entries()) {
      const block = renderDiagnosticEntry(report, entry, harnessList.length > 1);
      if (used + block.length + 1 > budget) {
        rendered.push(`- … ${diagnostics.length - index} more in the workflow run`);
        break;
      }
      rendered.push(block);
      used += block.length + 1;
    }
    lines.push(...rendered, ...closing);
  }
  lines.push(...footer);
  return `${lines.join("\n")}\n`;
}
