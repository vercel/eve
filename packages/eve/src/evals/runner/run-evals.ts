import type { Client } from "#client/client.js";
import type {
  EveEval,
  EveEvalConfig,
  EveEvalResult,
  EveEvalRunSummary,
  EveEvalTargetHandle,
} from "#evals/types.js";
import { resolveArtifactDirectory, writeArtifacts } from "#evals/runner/artifacts.js";
import { formatAttemptLabel } from "#evals/runner/attempt-label.js";
import { executeEval } from "#evals/runner/execute-eval.js";
import type { EvalReporter } from "#evals/runner/reporters/types.js";

const DEFAULT_MAX_CONCURRENCY = 8;

export interface RunEvalsOptions {
  readonly evaluations: readonly EveEval[];
  readonly config: EveEvalConfig;
  readonly setupContext?: unknown;
  readonly target: EveEvalTargetHandle;
  readonly client: Client;
  readonly appRoot: string;
  readonly reporters: readonly EvalReporter[];
  readonly includeEvalReporters?: boolean;
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
  readonly repeat?: number;
  readonly onEvalLog?: (evalId: string, message: string) => void;
}

interface ReporterBinding {
  readonly reporter: EvalReporter;
  readonly evalIds: ReadonlySet<string>;
}

export async function runEvals(options: RunEvalsOptions): Promise<EveEvalRunSummary> {
  const { config, target, client, appRoot } = options;
  const maxConcurrency = positiveInteger(
    "maxConcurrency",
    options.maxConcurrency ?? config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    options.maxConcurrency ?? config.maxConcurrency,
  );
  const repeat = positiveInteger(
    "repeat",
    options.repeat ?? config.repeat ?? 1,
    options.repeat ?? config.repeat,
  );

  const evaluations = options.evaluations.map((evaluation) =>
    applyConfigDefaults(evaluation, config),
  );
  const startedAt = new Date().toISOString();
  const bindings = buildReporterBindings({ ...options, evaluations });
  const reportersFor = (evaluation: EveEval): EvalReporter[] =>
    bindings
      .filter((binding) => binding.evalIds.has(evaluation.id))
      .map((binding) => binding.reporter);

  for (const binding of bindings) {
    await binding.reporter.onRunStart(
      evaluations.filter((evaluation) => binding.evalIds.has(evaluation.id)),
      target,
    );
  }

  const results: EveEvalResult[] = [];
  const pending = evaluations.flatMap((evaluation) =>
    Array.from({ length: repeat }, (_, index) => ({
      evaluation,
      attempt: repeat > 1 ? index + 1 : undefined,
    })),
  );
  const executing = new Set<Promise<void>>();
  let reporterQueue: Promise<void> = Promise.resolve();
  const enqueue = (
    evaluation: EveEval,
    callback: (reporter: EvalReporter) => void | Promise<void>,
  ): void => {
    reporterQueue = reporterQueue.then(async () => {
      for (const reporter of reportersFor(evaluation)) await callback(reporter);
    });
  };

  while (pending.length > 0 || executing.size > 0) {
    while (pending.length > 0 && executing.size < maxConcurrency) {
      const { evaluation, attempt } = pending.shift()!;
      const logLabel = formatAttemptLabel(evaluation.id, attempt);
      const evalStartedAt = new Date().toISOString();
      enqueue(evaluation, (reporter) =>
        reporter.onEvalStart?.({ evaluation, attempt, startedAt: evalStartedAt, target }),
      );

      const task = (async () => {
        const executed = await executeEval({
          client,
          evaluation,
          setupContext: options.setupContext,
          target,
          startedAt: evalStartedAt,
          timeoutMs: options.timeoutMs,
          onLog: options.onEvalLog && ((message) => options.onEvalLog?.(logLabel, message)),
          onSessionStart: (event) =>
            enqueue(evaluation, (reporter) =>
              reporter.onSessionStart?.({ evaluation, attempt, target, ...event }),
            ),
        });
        const result = attempt === undefined ? executed : { ...executed, attempt };
        results.push(result);
        for (const session of result.result.sessions ?? []) {
          if (session.sessionId === undefined) continue;
          const role = session.primary ? "primary session" : "secondary session";
          options.onEvalLog?.(logLabel, `workflow run id (${role}): ${session.sessionId}`);
        }
        enqueue(evaluation, (reporter) =>
          reporter.onEvalComplete(result, {
            evaluation,
            target,
            traceContexts: result.result.traceContexts,
          }),
        );
      })();
      const tracked = task.finally(() => executing.delete(tracked));
      executing.add(tracked);
    }
    if (executing.size > 0) await Promise.race(executing);
  }

  await reporterQueue;

  const order = new Map(evaluations.map((evaluation, index) => [evaluation.id, index]));
  results.sort(
    (a, b) =>
      (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0) || (a.attempt ?? 0) - (b.attempt ?? 0),
  );

  const summary: EveEvalRunSummary = {
    target,
    results,
    startedAt,
    completedAt: new Date().toISOString(),
    ...countResults(results),
  };
  await writeArtifacts(resolveArtifactDirectory(appRoot), summary);
  for (const binding of bindings) {
    await binding.reporter.onRunComplete(scopeSummary(summary, binding.evalIds));
  }
  return summary;
}

function positiveInteger(name: string, value: number, raw: number | undefined): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Eval ${name} must be a positive integer; got ${String(raw)}.`);
  }
  return value;
}

function buildReporterBindings(
  options: Omit<RunEvalsOptions, "evaluations"> & { readonly evaluations: readonly EveEval[] },
): ReporterBinding[] {
  const allIds = new Set(options.evaluations.map((evaluation) => evaluation.id));
  const runLevel = new Set<EvalReporter>(options.reporters);
  if (options.includeEvalReporters !== false) {
    for (const reporter of options.config.reporters ?? []) runLevel.add(reporter);
  }
  const bindings: ReporterBinding[] = [...runLevel].map((reporter) => ({
    reporter,
    evalIds: allIds,
  }));
  if (options.includeEvalReporters === false) return bindings;

  const scoped = new Map<EvalReporter, Set<string>>();
  for (const evaluation of options.evaluations) {
    for (const reporter of evaluation.reporters ?? []) {
      if (runLevel.has(reporter)) continue;
      const ids = scoped.get(reporter) ?? new Set<string>();
      ids.add(evaluation.id);
      scoped.set(reporter, ids);
    }
  }
  for (const [reporter, evalIds] of scoped) bindings.push({ reporter, evalIds });
  return bindings;
}

function applyConfigDefaults(evaluation: EveEval, config: EveEvalConfig): EveEval {
  const judge = evaluation.judge ?? config.judge;
  const timeoutMs = evaluation.timeoutMs ?? config.timeoutMs;
  return judge === evaluation.judge && timeoutMs === evaluation.timeoutMs
    ? evaluation
    : { ...evaluation, judge, timeoutMs };
}

function scopeSummary(summary: EveEvalRunSummary, evalIds: ReadonlySet<string>): EveEvalRunSummary {
  if (summary.results.every((result) => evalIds.has(result.id))) return summary;
  const results = summary.results.filter((result) => evalIds.has(result.id));
  return { ...summary, results, ...countResults(results) };
}

function countResults(
  results: readonly EveEvalResult[],
): Pick<EveEvalRunSummary, "passed" | "failed" | "scored" | "skipped" | "errored"> {
  const counts = { passed: 0, failed: 0, scored: 0, skipped: 0, errored: 0 };
  for (const result of results) {
    counts[result.verdict] += 1;
    if (result.error !== undefined) counts.errored += 1;
  }
  return counts;
}
