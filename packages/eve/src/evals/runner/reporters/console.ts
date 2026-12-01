import picocolors from "#compiled/picocolors/index.js";

import type { EveEval, EveEvalResult, EveEvalRunSummary, EveEvalTarget } from "#evals/types.js";
import {
  formatAssertionFailureDetailLines,
  formatAssertionFailureHeadline,
} from "#evals/runner/reporters/assertion-diagnostics.js";
import {
  exportedAssertionName,
  groupAssertionScores,
} from "#evals/runner/reporters/assertion-scores.js";
import {
  evalResultView,
  evalRunView,
  type EvalResultView,
  type EvalRunView,
} from "#evals/runner/reporters/report-view.js";
import type { EvalReporter } from "#evals/runner/reporters/types.js";

/**
 * Configuration for the console reporter. Every field is optional.
 */
export interface ConsoleReporterConfig {
  /** Function to print console log messages. */
  log?: (message: string) => void;
  /** Whether to log with colored output. */
  color?: boolean;
}

/**
 * Creates a {@link ConsoleReporter}.
 */
export function consoleReporter(config: ConsoleReporterConfig = {}): EvalReporter {
  return new ConsoleReporter(config);
}

class ConsoleReporter implements EvalReporter {
  readonly #log: (message: string) => void;
  readonly #colors: ReturnType<typeof picocolors.createColors>;

  constructor(config?: ConsoleReporterConfig) {
    this.#log = config?.log ?? console.log;
    this.#colors = picocolors.createColors(config?.color ?? Boolean(process.stdout.isTTY));
  }

  onRunStart(evaluations: readonly EveEval[], target: EveEvalTarget): void {
    this.#log("");
    this.#log(
      `${this.#colors.bold(this.#colors.cyan("EVALS"))} ${this.#colors.bold(String(evaluations.length))}`,
    );
    this.#log(
      `${this.#colors.dim("target")} ${target.kind === "local" ? this.#colors.green(target.url) : this.#colors.blue(target.url)}`,
    );
    this.#log("");
  }

  onEvalComplete(result: EveEvalResult): void {
    const view = evalResultView(result);

    const icon = this.#verdictIcon(view.verdict);
    const gateText =
      view.gates.length > 0
        ? this.#formatGateCount(view.gates.filter((gate) => gate.passed).length, view.gates.length)
        : "";
    const scoreText = view.softs
      .flatMap((assertion) =>
        assertion.score === undefined ? [] : [this.#formatScore(assertion.name, assertion.score)],
      )
      .join("  ");

    const line = [icon, this.#colors.dim(view.label), gateText, scoreText]
      .filter(Boolean)
      .join("  ");
    this.#log(line);

    for (const assertion of view.failedAssertions) {
      this.#log(`  ${this.#colors.red(`✗ ${formatAssertionFailureHeadline(assertion)}`)}`);
      for (const detailLine of formatAssertionFailureDetailLines(assertion)) {
        this.#log(`    ${this.#colors.red(detailLine)}`);
      }
    }

    for (const group of groupAssertionScores(view.softs, exportedAssertionName).values()) {
      if (group.assertions.every((assertion) => assertion.score === group.score)) continue;
      const name = group.assertions[0]!.name;
      this.#log(
        `  ${this.#colors.yellow(
          `⚠ ${name} recorded ${group.assertions.length} times with different scores; Braintrust and Datadog keep only the lowest. Add .label() to tell them apart.`,
        )}`,
      );
    }

    if (view.error) {
      this.#log(`  ${this.#colors.red(view.error)}`);
    }
    if (view.skipReason) {
      this.#log(`  ${this.#colors.dim(view.skipReason)}`);
    }
  }

  onRunComplete(summary: EveEvalRunSummary): void {
    const run = evalRunView(summary);
    this.#log("");

    this.#log(
      `${this.#colors.bold("Results:")} ${this.#summaryParts(run).join(", ")} ${this.#colors.dim(`(${run.total} total)`)}`,
    );

    if (run.gateTotals.total > 0) {
      const passedText = this.#colors.green(`${run.gateTotals.passed} passed`);
      const failedText =
        run.gateTotals.failed > 0 ? `, ${this.#colors.red(`${run.gateTotals.failed} failed`)}` : "";
      this.#log(`${this.#colors.bold("Gates:")} ${passedText}${failedText}`);
    }

    if (run.repeatability.length > 0) {
      this.#log("");
      this.#log(this.#colors.bold("Repeatability:"));
      for (const { id, passed, total } of run.repeatability) {
        const text = `${passed}/${total} passed`;
        const colored =
          passed === total
            ? this.#colors.green(text)
            : passed === 0
              ? this.#colors.red(text)
              : this.#colors.yellow(text);
        this.#log(`  ${colored}  ${this.#colors.dim(id)}`);
      }
    }

    if (run.scoreAverages.length > 0) {
      this.#log("");
      for (const { name, avg, count } of run.scoreAverages) {
        const avgText = this.#formatScore(name, avg);
        this.#log(`  ${avgText} ${this.#colors.dim(`(${count} evals)`)}`);
      }
    }

    this.#log("");
    this.#log(this.#colors.dim(`Completed in ${formatDuration(run.durationMs)}`));
    this.#log("");
  }

  #summaryParts(run: EvalRunView): string[] {
    const parts: string[] = [];
    if (run.passed > 0) parts.push(this.#colors.green(`${run.passed} passed`));
    if (run.failed > 0) parts.push(this.#colors.red(`${run.failed} failed`));
    if (run.scored > 0) parts.push(this.#colors.yellow(`${run.scored} scored`));
    if (run.skipped > 0) parts.push(this.#colors.dim(`${run.skipped} skipped`));
    if (parts.length === 0) parts.push(this.#colors.dim("0 evals"));
    return parts;
  }

  #verdictIcon(verdict: EvalResultView["verdict"]): string {
    switch (verdict) {
      case "passed":
        return this.#colors.green("✓");
      case "failed":
        return this.#colors.red("✗");
      case "scored":
        return this.#colors.yellow("○");
      case "skipped":
        return this.#colors.dim("–");
    }
  }

  #formatGateCount(passed: number, total: number): string {
    const label = `gates ${passed}/${total}`;
    return passed === total ? this.#colors.green(label) : this.#colors.red(label);
  }

  #formatScore(name: string, score: number): string {
    const rounded = Math.round(score * 100);
    const label = `${name}: ${rounded}%`;

    if (score === 1) return this.#colors.green(label);
    if (score === 0) return this.#colors.red(label);
    return this.#colors.yellow(label);
  }
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = ((ms % 60_000) / 1_000).toFixed(0);
  return `${minutes}m ${seconds}s`;
}
