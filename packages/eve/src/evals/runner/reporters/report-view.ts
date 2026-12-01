import { outputOf } from "#evals/output.js";
import type { AssertionResult, EveEval, EveEvalResult, EveEvalRunSummary } from "#evals/types.js";
import { formatAttemptLabel } from "#evals/runner/attempt-label.js";
import {
  composeAssertionScoreMetadata,
  exportedAssertionName,
  groupAssertionScores,
} from "#evals/runner/reporters/assertion-scores.js";
import { resolveRuntimeTraceLinks } from "#evals/runner/reporters/datadog-runtime-trace-links.js";

const EXPECTED_OUTPUT_METADATA_KEYS: ReadonlySet<string> = new Set([
  "expectedOutput",
  "expected",
  "expected_output",
]);

export type EvalResultView = ReturnType<typeof evalResultView>;
export type EvalRunView = ReturnType<typeof evalRunView>;

export function evalResultView(result: EveEvalResult, evaluation?: EveEval) {
  const traceContexts = result.result.traceContexts;
  return {
    id: result.id,
    attempt: result.attempt,
    label: formatAttemptLabel(result.id, result.attempt),
    verdict: result.verdict,
    status: result.result.status,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    durationMs: Date.parse(result.completedAt) - Date.parse(result.startedAt),
    input: resolveInput(result, evaluation),
    description: evaluation?.description,
    output: outputOf(result.result),
    expectedOutput: resolveExpectedOutput(evaluation),
    metadata: stripExpectedOutput(evaluation?.metadata),
    tags: evaluation?.tags ?? [],
    error: result.error,
    skipReason: result.skipReason,
    sessionId: result.result.sessionId,
    runtimeMetadata: resolveRuntimeMetadata(result),
    failureCode: result.result.derived.failureCode,
    traceContexts,
    traceIds: [...new Set(traceContexts.map((context) => context.traceId))],
    runtimeTraceLinks: resolveRuntimeTraceLinks(traceContexts),
    assertions: result.assertions,
    gates: result.assertions.filter((assertion) => assertion.severity === "gate"),
    softs: result.assertions.filter((assertion) => assertion.severity === "soft"),
    failedAssertions: result.assertions.filter((assertion) => assertion.passed === false),
    assertionScores: composeAssertionScoreMetadata(result.assertions),
    exportedScores: resolveExportedScores(result.assertions),
    logs: result.result.logs,
  };
}

export function evalRunView(
  summary: EveEvalRunSummary,
  evaluations?: ReadonlyMap<string, EveEval>,
) {
  const results = summary.results.map((result) =>
    evalResultView(result, evaluations?.get(result.id)),
  );
  return {
    results,
    passed: summary.passed,
    failed: summary.failed,
    scored: summary.scored,
    skipped: summary.skipped,
    errored: summary.errored,
    total: results.length,
    startedAt: summary.startedAt,
    completedAt: summary.completedAt,
    durationMs: Date.parse(summary.completedAt) - Date.parse(summary.startedAt),
    gateTotals: aggregateGates(results),
    scoreAverages: aggregateScoreAverages(results),
    repeatability: aggregateRepeatability(results),
  };
}

function resolveInput(result: EveEvalResult, evaluation: EveEval | undefined): unknown {
  for (const event of result.result.events) {
    if (event.type === "delivery.consumed") return event.data.parts;
  }
  return evaluation?.description ?? "";
}

function resolveExpectedOutput(evaluation: EveEval | undefined): unknown {
  const metadata = evaluation?.metadata;
  return metadata && (metadata.expectedOutput ?? metadata.expected ?? metadata.expected_output);
}

function stripExpectedOutput(
  metadata: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (!EXPECTED_OUTPUT_METADATA_KEYS.has(key)) stripped[key] = value;
  }
  return stripped;
}

function resolveRuntimeMetadata(result: EveEvalResult): Record<string, unknown> {
  const { derived } = result.result;
  return {
    eveSessionId: result.result.sessionId,
    eveStatus: result.result.status,
    eveVerdict: result.verdict,
    eveSkipReason: result.skipReason,
    eveToolCalls: derived.toolCalls.map((call) => call.name),
    eveSubagentCalls: derived.subagentCalls.map((call) => call.name),
    eveSkillLoads: derived.skillLoads.map((load) => load.skill),
    eveAwaitingInput: result.result.status === "awaiting-input",
    eveSessionEnded: result.result.sessionEnded,
  };
}

function resolveExportedScores(assertions: readonly AssertionResult[]): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const [name, group] of groupAssertionScores(assertions, exportedAssertionName)) {
    if (group.score !== undefined) scores[name] = group.score;
  }
  return scores;
}

function aggregateGates(results: readonly EvalResultView[]): {
  passed: number;
  failed: number;
  total: number;
} {
  let passed = 0;
  let failed = 0;
  for (const result of results) {
    for (const gate of result.gates) {
      if (gate.passed) passed += 1;
      else failed += 1;
    }
  }
  return { passed, failed, total: passed + failed };
}

function aggregateScoreAverages(
  results: readonly EvalResultView[],
): { name: string; avg: number; count: number }[] {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const result of results) {
    for (const [name, group] of groupAssertionScores(result.softs, (assertion) => assertion.name)) {
      if (group.score === undefined) continue;
      const entry = totals.get(name) ?? { sum: 0, count: 0 };
      entry.sum += group.score;
      entry.count += 1;
      totals.set(name, entry);
    }
  }
  return [...totals.entries()].map(([name, { sum, count }]) => ({ name, avg: sum / count, count }));
}

function aggregateRepeatability(
  results: readonly EvalResultView[],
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
