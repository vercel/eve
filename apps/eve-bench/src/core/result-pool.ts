import { isEveFamily } from "./harness-names.ts";
import { modelVersionKey } from "./model-version.ts";
import { isCompleteMeasuredResult } from "./result-store.ts";
import { summarize, type JobResult, type PooledRunReference, type TrialResult } from "./result.ts";

/** Default maximum number of recent compatible runs pooled for stored baselines and references. */
export const DEFAULT_POOL_WINDOW = 5;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Whether `candidate` measures the exact same harness configuration, model release, dataset,
 * execution controls, and verifiers as `anchor`, so their trials can be pooled across runs.
 *
 * `eve`-family harnesses also require the same agent source revision so distinct agent commits are
 * never mixed; version-pinned peer CLIs (`opencode`, `pi`, `fx`, ...) are pinned by
 * `harnessSettings` and pool across agent-repo commits.
 */
export function canPoolResults(anchor: JobResult, candidate: JobResult): boolean {
  if (!isCompleteMeasuredResult(anchor) || !isCompleteMeasuredResult(candidate)) return false;
  if (anchor.harness !== candidate.harness) return false;
  if ((anchor.contender ?? null) !== (candidate.contender ?? null)) return false;
  if (anchor.model !== candidate.model) return false;
  if (
    anchor.dataset.name !== candidate.dataset.name ||
    anchor.dataset.version !== candidate.dataset.version ||
    anchor.dataset.commit !== candidate.dataset.commit
  ) {
    return false;
  }
  const ap = anchor.provenance;
  const cp = candidate.provenance;
  if (!ap || !cp) return false;
  if (anchor.model !== "none") {
    if (!ap.modelVersion || !cp.modelVersion) return false;
    if (modelVersionKey(ap.modelVersion) !== modelVersionKey(cp.modelVersion)) return false;
  }
  for (const key of ["attempts", "nativeBuild", "topology", "snapshot", "vcpus"] as const) {
    if (ap.execution[key] !== cp.execution[key]) return false;
  }
  if (!ap.harnessSettings || !cp.harnessSettings) return false;
  if (stable(ap.harnessSettings) !== stable(cp.harnessSettings)) return false;
  if (stable(ap.subjectEve ?? null) !== stable(cp.subjectEve ?? null)) return false;
  if (stable(ap.verifiers) !== stable(cp.verifiers)) return false;
  if (isEveFamily(anchor.harness)) {
    if (ap.source?.path !== cp.source?.path) return false;
    if (!ap.source?.revision || ap.source.revision !== cp.source?.revision) return false;
  }
  return true;
}

function runReference(result: JobResult): readonly PooledRunReference[] {
  const existing = result.provenance?.pooledRuns;
  if (existing && existing.length > 0) return existing;
  const entry: { -readonly [K in keyof PooledRunReference]: PooledRunReference[K] } = {
    job: result.job,
    attempts: result.provenance?.execution.attempts ?? 1,
  };
  if (result.provenance?.run?.id) entry.runId = result.provenance.run.id;
  if (result.provenance?.run?.url) entry.runUrl = result.provenance.run.url;
  if (result.provenance?.source?.revision) entry.revision = result.provenance.source.revision;
  return [entry];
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
  if (results.length === 1) return results[0]!;
  const anchor = results[0]!;
  const unique: JobResult[] = [anchor];
  const seenRuns = new Set([runIdentityKey(anchor)]);
  for (const candidate of results.slice(1)) {
    if (!canPoolResults(anchor, candidate)) {
      throw new Error(`Cannot pool incompatible JobResult ${candidate.job} with ${anchor.job}`);
    }
    const key = runIdentityKey(candidate);
    if (seenRuns.has(key)) continue;
    seenRuns.add(key);
    unique.push(candidate);
  }
  if (unique.length === 1) return anchor;

  const tasks = Object.keys(anchor.provenance!.verifiers).sort();
  const trials: TrialResult[] = [];
  for (const task of tasks) {
    let nextAttempt = 1;
    for (const run of unique) {
      const taskTrials = run.trials
        .filter((trial) => trial.task === task)
        .sort((a, b) => a.attempt - b.attempt);
      for (const trial of taskTrials) {
        trials.push({ ...trial, attempt: nextAttempt++ });
      }
    }
  }
  const pooledRuns = unique.flatMap(runReference);
  const totalAttempts = unique.reduce(
    (sum, run) => sum + (run.provenance?.execution.attempts ?? 0),
    0,
  );
  return {
    ...anchor,
    trials,
    summary: summarize(trials),
    provenance: {
      ...anchor.provenance!,
      execution: {
        ...anchor.provenance!.execution,
        attempts: totalAttempts,
      },
      pooledRuns,
    },
  };
}
