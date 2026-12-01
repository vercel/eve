import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { EveEvalRunSummary } from "#evals/types.js";
import { truncateDiagnostic } from "#evals/diagnostics.js";
import { formatAssertionFailureHeadline } from "#evals/runner/reporters/assertion-diagnostics.js";
import {
  evalRunView,
  type EvalResultView,
  type EvalRunView,
} from "#evals/runner/reporters/report-view.js";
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
    const xml = renderJUnit(evalRunView(summary), { suiteName: this.#config.suiteName });
    await mkdir(dirname(this.#config.filePath), { recursive: true });
    await writeFile(this.#config.filePath, xml);
  }
}

function renderJUnit(run: EvalRunView, input: { readonly suiteName?: string }): string {
  const failures = run.failed + run.scored;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${escapeXml(input.suiteName ?? "eve evals")}" tests="${run.total}" failures="${failures}" skipped="${run.skipped}" time="${formatSeconds(durationSeconds(run.durationMs))}">`,
    ...run.results.map(renderTestCase),
    "</testsuite>",
    "",
  ].join("\n");
}

function renderTestCase(result: EvalResultView): string {
  const attrs = `classname="eve.eval" name="${escapeXml(result.label)}" time="${formatSeconds(durationSeconds(result.durationMs))}"`;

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

function buildFailureDetail(result: EvalResultView): Record<string, unknown> {
  return {
    verdict: result.verdict,
    error: result.error,
    assertions: result.assertions,
    logs: result.logs,
  };
}

function failureMessage(result: EvalResultView): string {
  if (result.error !== undefined) return result.error;
  if (result.failedAssertions.length > 0) {
    return truncateDiagnostic(
      result.failedAssertions.map(formatAssertionFailureHeadline).join("; "),
      1_000,
    );
  }
  if (result.verdict === "scored") return "score below threshold";
  return result.verdict;
}

function durationSeconds(ms: number): number {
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
