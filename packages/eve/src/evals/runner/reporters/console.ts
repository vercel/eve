import picocolors from "#compiled/picocolors/index.js";

import type {
  AssertionResult,
  EveEval,
  EveEvalGateResult,
  EveEvalResult,
  EveEvalRunSummary,
  EveEvalSpendSummary,
  EveEvalTarget,
} from "#evals/types.js";
import {
  formatAssertionFailureDetailLines,
  formatAssertionFailureHeadline,
} from "#evals/runner/reporters/assertion-diagnostics.js";
import {
  exportedAssertionName,
  groupAssertionScores,
} from "#evals/runner/reporters/assertion-scores.js";
import { formatAttemptLabel } from "#evals/runner/attempt-label.js";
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
    const targetLabel =
      target.kind === "none"
        ? this.#colors.dim("none")
        : target.kind === "local"
          ? this.#colors.green(target.url)
          : this.#colors.blue(target.url);
    this.#log(`${this.#colors.dim("target")} ${targetLabel}`);
    this.#log("");
  }

  onEvalComplete(result: EveEvalResult): void {
    const { assertions, verdict, error, skipReason } = result;
    const gates = assertions.filter((assertion) => assertion.severity === "gate");
    const softs = assertions.filter((assertion) => assertion.severity === "soft");

    const icon = this.#verdictIcon(verdict);
    const gateText =
      gates.length > 0
        ? this.#formatGateCount(gates.filter((gate) => gate.passed).length, gates.length)
        : "";
    const scoreText = softs
      .flatMap((assertion) =>
        assertion.score === undefined ? [] : [this.#formatScore(assertion.name, assertion.score)],
      )
      .join("  ");

    const label = formatAttemptLabel(result.id, result.attempt);
    const line = [icon, this.#colors.dim(label), gateText, scoreText].filter(Boolean).join("  ");
    this.#log(line);

    for (const assertion of assertions) {
      if (assertion.passed !== false) continue;
      this.#log(`  ${this.#colors.red(`✗ ${formatAssertionFailureHeadline(assertion)}`)}`);
      for (const detailLine of formatAssertionFailureDetailLines(assertion)) {
        this.#log(`    ${this.#colors.red(detailLine)}`);
      }
    }

    for (const group of groupAssertionScores(softs, exportedAssertionName).values()) {
      if (group.assertions.every((assertion) => assertion.score === group.score)) continue;
      const name = group.assertions[0]!.name;
      this.#log(
        `  ${this.#colors.yellow(
          `⚠ ${name} recorded ${group.assertions.length} times with different scores; Braintrust and Datadog keep only the lowest. Add .label() to tell them apart.`,
        )}`,
      );
    }

    if (error) {
      this.#log(`  ${this.#colors.red(error)}`);
    }
    if (skipReason) {
      this.#log(`  ${this.#colors.dim(skipReason)}`);
    }
  }

  onRunComplete(summary: EveEvalRunSummary): void {
    this.#log("");

    const { passed, failed, scored, skipped, results } = summary;
    const total = results.length;
    const parts: string[] = [];

    if (passed > 0) {
      parts.push(this.#colors.green(`${passed} passed`));
    }
    if (failed > 0) {
      parts.push(this.#colors.red(`${failed} failed`));
    }
    if (scored > 0) {
      parts.push(this.#colors.yellow(`${scored} scored`));
    }
    if (skipped > 0) {
      parts.push(this.#colors.dim(`${skipped} skipped`));
    }
    if (parts.length === 0) {
      parts.push(this.#colors.dim("0 evals"));
    }

    this.#log(
      `${this.#colors.bold("Results:")} ${parts.join(", ")} ${this.#colors.dim(`(${total} total)`)}`,
    );

    const gateTotals = this.#aggregateGates(results);
    if (gateTotals.total > 0) {
      const passedText = this.#colors.green(`${gateTotals.passed} passed`);
      const failedText =
        gateTotals.failed > 0 ? `, ${this.#colors.red(`${gateTotals.failed} failed`)}` : "";
      this.#log(`${this.#colors.bold("Gates:")} ${passedText}${failedText}`);
    }

    this.#logSpend(summary.spend);
    this.#logGate(summary.gate);

    const repeatability = aggregateAttempts(results);
    if (repeatability.length > 0) {
      this.#log("");
      this.#log(this.#colors.bold("Repeatability:"));
      for (const { id, passed, total } of repeatability) {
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

    const scoreAggregates = this.#aggregateScores(results);
    if (scoreAggregates.length > 0) {
      this.#log("");
      for (const { name, avg, count } of scoreAggregates) {
        const avgText = this.#formatScore(name, avg);
        this.#log(`  ${avgText} ${this.#colors.dim(`(${count} evals)`)}`);
      }
    }

    const duration = computeDurationMs(summary.startedAt, summary.completedAt);
    this.#log("");
    this.#log(this.#colors.dim(`Completed in ${formatDuration(duration)}`));
    this.#log("");
  }

  #logSpend(spend: EveEvalSpendSummary | undefined): void {
    if (spend === undefined) return;
    if (spend.totalUsd <= 0 && spend.maxSpendUsd === undefined) return;

    const total = formatUsd(spend.totalUsd);
    const cap = spend.maxSpendUsd === undefined ? "" : ` of ${formatUsd(spend.maxSpendUsd)} cap`;
    this.#log(`${this.#colors.bold("Spend:")} ${total}${cap}`);

    if (spend.capExceeded) {
      const skipped =
        spend.skippedDueToCap > 0
          ? ` ${spend.skippedDueToCap} ${spend.skippedDueToCap === 1 ? "eval was" : "evals were"} skipped.`
          : "";
      this.#log(
        this.#colors.red(
          `  Spend cap reached, so the run stopped before every eval finished.${skipped}`,
        ),
      );
    }
    if (spend.unpricedEvals > 0) {
      this.#log(
        this.#colors.dim(
          `  ${spend.unpricedEvals} ${spend.unpricedEvals === 1 ? "eval reported" : "evals reported"} no cost, so the total may be low.`,
        ),
      );
    }
  }

  #logGate(gate: EveEvalGateResult | undefined): void {
    if (gate === undefined) return;
    if (gate.passed) {
      this.#log(`${this.#colors.bold("Gate:")} ${this.#colors.green("passed")}`);
      return;
    }
    const reason = gate.reason === undefined ? "" : `: ${gate.reason}`;
    this.#log(`${this.#colors.bold("Gate:")} ${this.#colors.red(`failed${reason}`)}`);
  }

  #verdictIcon(verdict: EveEvalResult["verdict"]): string {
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

  #aggregateGates(results: readonly EveEvalResult[]): {
    passed: number;
    failed: number;
    total: number;
  } {
    let passed = 0;
    let failed = 0;
    for (const result of results) {
      for (const assertion of gatesOf(result)) {
        if (assertion.passed) passed += 1;
        else failed += 1;
      }
    }
    return { passed, failed, total: passed + failed };
  }

  #aggregateScores(
    results: readonly EveEvalResult[],
  ): { name: string; avg: number; count: number }[] {
    const totals = new Map<string, { sum: number; count: number }>();

    for (const result of results) {
      const softs = result.assertions.filter((assertion) => assertion.severity === "soft");
      for (const [name, group] of groupAssertionScores(softs, (assertion) => assertion.name)) {
        if (group.score === undefined) continue;
        const entry = totals.get(name);
        if (entry) {
          entry.sum += group.score;
          entry.count += 1;
        } else {
          totals.set(name, { sum: group.score, count: 1 });
        }
      }
    }

    return [...totals.entries()].map(([name, { sum, count }]) => ({
      name,
      avg: sum / count,
      count,
    }));
  }
}

function aggregateAttempts(
  results: readonly EveEvalResult[],
): { id: string; passed: number; total: number }[] {
  const totals = new Map<string, { passed: number; total: number }>();
  for (const result of results) {
    if (result.attempt === undefined) continue;
    if (result.verdict !== "passed" && result.verdict !== "failed") continue;
    const entry = totals.get(result.id) ?? { passed: 0, total: 0 };
    entry.total += 1;
    if (result.verdict === "passed") entry.passed += 1;
    totals.set(result.id, entry);
  }
  return [...totals.entries()].map(([id, counts]) => ({ id, ...counts }));
}

function formatUsd(usd: number): string {
  return `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
}

function gatesOf(result: EveEvalResult): readonly AssertionResult[] {
  return result.assertions.filter((assertion) => assertion.severity === "gate");
}

function computeDurationMs(startedAt: string, completedAt: string): number {
  return new Date(completedAt).getTime() - new Date(startedAt).getTime();
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = ((ms % 60_000) / 1_000).toFixed(0);
  return `${minutes}m ${seconds}s`;
}
