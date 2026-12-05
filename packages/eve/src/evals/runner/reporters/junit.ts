import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { EveEvalResult, EveEvalRunSummary } from "#evals/types.js";
import { truncateDiagnostic } from "#evals/diagnostics.js";
import { formatAttemptLabel } from "#evals/runner/attempt-label.js";
import { formatAssertionFailureHeadline } from "#evals/runner/reporters/assertion-diagnostics.js";
import type { EvalReporter } from "#evals/runner/reporters/types.js";

/** Options for {@link junitReporter}: the XML file to write and an optional testsuite name. */
export interface JUnitReporterConfig {
  readonly filePath: string;
  readonly suiteName?: string;
}

/**
 * Creates a reporter that writes one JUnit XML testsuite for an eval run.
 * Each eval becomes one `<testcase>` named by its path-derived id.
 */
export function junitReporter(config: JUnitReporterConfig): EvalReporter {
  return new JUnitReporter(config);
}

class JUnitReporter implements EvalReporter {
  readonly #config: JUnitReporterConfig;

  constructor(config: JUnitReporterConfig) {
    this.#config = config;
  }

  onRunStart(): void {}

  onEvalComplete(): void {}

  async onRunComplete(summary: EveEvalRunSummary): Promise<void> {
    const xml = renderJUnit(summary, { suiteName: this.#config.suiteName });
    await mkdir(dirname(this.#config.filePath), { recursive: true });
    await writeFile(this.#config.filePath, xml);
  }
}

function renderJUnit(summary: EveEvalRunSummary, input: { readonly suiteName?: string }): string {
  const suiteFailures = suiteLevelFailures(summary);
  const failures = summary.failed + summary.scored + suiteFailures.length;
  const cases = [...summary.results.map(renderTestCase), ...suiteFailures.map(renderSuiteFailure)];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${escapeXml(input.suiteName ?? "eve evals")}" tests="${summary.results.length + suiteFailures.length}" failures="${failures}" skipped="${summary.skipped}" time="${formatSeconds(durationSeconds(summary))}">`,
    ...cases,
    "</testsuite>",
    "",
  ].join("\n");
}

interface SuiteFailure {
  readonly name: string;
  readonly message: string;
}

function suiteLevelFailures(summary: EveEvalRunSummary): SuiteFailure[] {
  const failures: SuiteFailure[] = [];
  if (summary.gate?.passed === false) {
    failures.push({
      name: "eve.gate",
      message: summary.gate.reason ?? "suite gate failed",
    });
  }
  if (summary.spend?.capExceeded === true) {
    const { totalUsd, maxSpendUsd, skippedDueToCap } = summary.spend;
    const cap = maxSpendUsd === undefined ? "" : ` of $${maxSpendUsd}`;
    failures.push({
      name: "eve.spend-cap",
      message: `spend cap reached at $${totalUsd}${cap}; ${skippedDueToCap} eval${skippedDueToCap === 1 ? "" : "s"} skipped`,
    });
  }
  return failures;
}

function renderSuiteFailure(failure: SuiteFailure): string {
  return [
    `  <testcase classname="eve.suite" name="${escapeXml(failure.name)}" time="0.000">`,
    `    <failure message="${escapeXml(failure.message)}">${escapeXml(failure.message)}</failure>`,
    "  </testcase>",
  ].join("\n");
}

function renderTestCase(result: EveEvalResult): string {
  const attrs = `classname="eve.eval" name="${escapeXml(formatAttemptLabel(result.id, result.attempt))}" time="${formatSeconds(durationSeconds(result))}"`;

  if (result.verdict === "passed") {
    return `  <testcase ${attrs}/>`;
  }
  if (result.verdict === "skipped") {
    return [
      `  <testcase ${attrs}>`,
      `    <skipped message="${escapeXml(result.skipReason ?? "skipped")}"/>`,
      "  </testcase>",
    ].join("\n");
  }

  const message = failureMessage(result);
  return [
    `  <testcase ${attrs}>`,
    `    <failure message="${escapeXml(message)}">${escapeXml(JSON.stringify(buildFailureDetail(result), null, 2))}</failure>`,
    "  </testcase>",
  ].join("\n");
}

function buildFailureDetail(result: EveEvalResult): Record<string, unknown> {
  return {
    verdict: result.verdict,
    error: result.error,
    assertions: result.assertions,
    logs: result.result.logs,
  };
}

function failureMessage(result: EveEvalResult): string {
  if (result.error !== undefined) return result.error;
  const failed = result.assertions.filter((assertion) => assertion.passed === false);
  if (failed.length > 0) {
    return truncateDiagnostic(failed.map(formatAssertionFailureHeadline).join("; "), 1_000);
  }
  if (result.verdict === "scored") return "score below threshold";
  return result.verdict;
}

function durationSeconds(timed: {
  readonly startedAt: string;
  readonly completedAt: string;
}): number {
  const ms = new Date(timed.completedAt).getTime() - new Date(timed.startedAt).getTime();
  return Math.max(0, ms / 1_000);
}

function formatSeconds(seconds: number): string {
  return seconds.toFixed(3);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
