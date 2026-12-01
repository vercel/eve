import { isEveFamily } from "./harness-names.ts";
import { modelVersionKey } from "./model-version.ts";
import { isCompleteMeasuredResult } from "./result-store.ts";
import { summarize, type JobResult, type PooledRunReference, type TrialResult } from "./result.ts";
import { compact } from "./object.ts";

/** Default maximum number of recent compatible runs pooled for stored baselines and references. */
export const DEFAULT_POOL_WINDOW = 5;

/** Execution controls that must match for results to be compared or pooled. */
export const EXECUTION_CONTROLS = [
  "attempts",
  "nativeBuild",
  "topology",
  "snapshot",
  "vcpus",
] as const;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

type Provenance = NonNullable<JobResult["provenance"]>;

const POOL_IDENTITY: readonly ((result: JobResult, provenance: Provenance) => unknown)[] = [
  (result) => result.harness,
  (result) => result.contender ?? null,
  (result) => result.model,
  (result) => result.dataset.name,
  (result) => result.dataset.version,
  (result) => result.dataset.commit,
  ...EXECUTION_CONTROLS.map(
    (key) => (_: JobResult, provenance: Provenance) => provenance.execution[key],
  ),
  (_, provenance) => stable(provenance.harnessSettings),
  (_, provenance) => stable(provenance.subjectEve ?? null),
  (_, provenance) => stable(provenance.verifiers),
  (_, provenance) => provenance.source?.path,
];

/**
 * Whether `candidate` measures the exact same harness configuration, model release, dataset,
 * execution controls, and verifiers as `anchor`, so their trials can be pooled across runs.
 *
 * `eve`-family harnesses also require the same agent source revision so distinct agent commits are
 * never mixed; version-pinned peer CLIs (`opencode`, `pi`, `fx`, ...) are pinned by
 * `harnessSettings` and pool across agent-repo commits.
 */
export function canPoolResults(anchor: JobResult, candidate: JobResult): boolean {
  const ap = anchor.provenance;
  const cp = candidate.provenance;
  if (!isCompleteMeasuredResult(anchor) || !isCompleteMeasuredResult(candidate) || !ap || !cp)
    return false;
  if (!ap.harnessSettings || !cp.harnessSettings) return false;
  if (
    anchor.model !== "none" &&
    (!ap.modelVersion ||
      !cp.modelVersion ||
      modelVersionKey(ap.modelVersion) !== modelVersionKey(cp.modelVersion))
  )
    return false;
  if (
    isEveFamily(anchor.harness) &&
    (!ap.source?.revision || ap.source.revision !== cp.source?.revision)
  )
    return false;
  return POOL_IDENTITY.every((key) => key(anchor, ap) === key(candidate, cp));
}

function runReference(result: JobResult): readonly PooledRunReference[] {
  const provenance = result.provenance;
  if (provenance?.pooledRuns?.length) return provenance.pooledRuns;
  return [
    compact({
      job: result.job,
      attempts: provenance?.execution.attempts ?? 1,
      runId: provenance?.run?.id || undefined,
      runUrl: provenance?.run?.url || undefined,
      revision: provenance?.source?.revision || undefined,
    }),
  ];
}

function runIdentityKey(result: JobResult): string {
  const run = result.provenance?.run;
  return run ? `${run.repository}#${run.id}#${run.attempt}#${result.job}` : result.job;
}

/**
 * Combines one or more compatible `JobResult`s (ordered newest-first) into a single pooled
 * `JobResult` with sequential per-task attempt indices (`1..totalAttempts`) and `pooledRuns`
 * provenance. A singleton input is returned untouched.
 */
export function poolJobResults(results: readonly JobResult[]): JobResult {
  if (results.length === 0) throw new Error("poolJobResults requires at least one JobResult");
  const anchor = results[0]!;
  const unique = new Map([[runIdentityKey(anchor), anchor]]);
  for (const candidate of results.slice(1)) {
    if (!canPoolResults(anchor, candidate))
      throw new Error(`Cannot pool incompatible JobResult ${candidate.job} with ${anchor.job}`);
    if (!unique.has(runIdentityKey(candidate))) unique.set(runIdentityKey(candidate), candidate);
  }
  if (unique.size === 1) return anchor;
  const runs = [...unique.values()];
  const trials: TrialResult[] = Object.keys(anchor.provenance!.verifiers)
    .sort()
    .flatMap((task) => {
      const ordered = runs.flatMap((run) =>
        run.trials.filter((trial) => trial.task === task).sort((a, b) => a.attempt - b.attempt),
      );
      return ordered.map((trial, index) => ({ ...trial, attempt: index + 1 }));
    });
  return {
    ...anchor,
    trials,
    summary: summarize(trials),
    provenance: {
      ...anchor.provenance!,
      execution: {
        ...anchor.provenance!.execution,
        attempts: runs.reduce((sum, run) => sum + (run.provenance?.execution.attempts ?? 0), 0),
      },
      pooledRuns: runs.flatMap(runReference),
    },
  };
}
