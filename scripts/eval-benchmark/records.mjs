// One record per planned or captured eval attempt. A missing job or eval is a gap;
// a live eval that only used another model is excluded instead. Compare model
// metrics by eval, fixture digest, model id/release and world; framework metrics
// by eval, fixture digest, world, runner OS and model class.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { classifyOutcome } from "../eval-metrics/gaps.mjs";
import {
  METRICS_VERSION,
  deriveAttemptMetrics,
  listEvalArtifacts,
} from "../eval-metrics/standard.mjs";
import { isMainModule } from "../lib/cli.mjs";
import { readJsonSync } from "../lib/reports.mjs";
import { cliArgs, recordInput, writeRecords } from "./artifacts.mjs";

export const RECORD_SCHEMA_VERSION = 1;
export const LEG_ARTIFACT_PREFIX = "benchmark-leg-";

/** Map downloaded leg directories onto planned legs, rejecting anything unplanned. */
export function readLegs(plan, legsDir) {
  const planned = new Set(plan.legs.map((leg) => leg.leg_id));
  const found = new Map();
  const entries = existsSync(legsDir) ? readdirSync(legsDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(LEG_ARTIFACT_PREFIX))
      throw new Error(
        `Unexpected entry "${entry.name}" in ${legsDir}; expected ${LEG_ARTIFACT_PREFIX}<leg_id> directories.`,
      );
    const dir = join(legsDir, entry.name);
    const metaPath = join(dir, "meta.json");
    if (!existsSync(metaPath)) throw new Error(`${dir} has no meta.json.`);
    const meta = readJsonSync(metaPath);
    if (`${LEG_ARTIFACT_PREFIX}${meta.leg_id}` !== entry.name)
      throw new Error(`${metaPath}: leg_id "${meta.leg_id}" does not match its artifact name.`);
    if (!planned.has(meta.leg_id))
      throw new Error(`${metaPath}: leg "${meta.leg_id}" was not planned.`);
    if (meta.sha !== plan.sha)
      throw new Error(`${metaPath}: ran at ${meta.sha}, but the plan is for ${plan.sha}.`);
    const expectedPath = join(dir, "expected.json");
    found.set(meta.leg_id, {
      dir,
      meta,
      world: readWorldProbe(join(dir, "world")),
      expected: existsSync(expectedPath)
        ? readJsonSync(expectedPath).map((entry) => entry.id)
        : undefined,
    });
  }
  return plan.legs.map((leg) => ({ leg, ...found.get(leg.leg_id) }));
}

/** A leg's exported workflow runs by session id, or undefined when it exported none. */
function readWorldProbe(dir) {
  if (!existsSync(dir)) return undefined;
  const runs = new Map();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const run = readJsonSync(join(dir, name));
    if (`${run.runId}.json` !== name)
      throw new Error(`${join(dir, name)}: run "${run.runId}" does not match its file name.`);
    runs.set(run.runId, run);
  }
  return runs;
}

/** Path of a leg's raw tree, relative to the run's Blob prefix. */
export function legArtifactPath(leg) {
  return `raw/${leg.fixture}/${leg.model_name}/${leg.world}/${leg.attempt}`;
}

export function buildRecords({ plan, legs, githubRunId, runAttempt }) {
  const excluded = [];
  const fixtures = new Map(plan.registry.fixtures.map((fixture) => [fixture.name, fixture]));
  const releases = new Map(plan.registry.models.map((model) => [model.id, model.release]));
  const attempts = [];
  for (const { leg, dir, meta, expected, world } of legs) {
    const fixture = fixtures.get(leg.fixture);
    const artifacts = dir === undefined ? [] : listEvalArtifacts(join(dir, "run"));
    const results = new Map();
    for (const path of artifacts) {
      const artifact = readJsonSync(path);
      results.set(artifact.id, artifact);
    }
    const expectedIds = expected ?? fixture.eval_ids;
    for (const evalId of new Set([...expectedIds, ...results.keys()])) {
      const artifact = results.get(evalId);
      if (leg.kind === "live" && artifact !== undefined && !ranOnModel(artifact, leg.model_id)) {
        excluded.push({ leg_id: leg.leg_id, eval_id: evalId });
        continue;
      }
      attempts.push({ leg, meta, world, dir, fixture, artifact, evalId });
    }
  }

  const records = attempts.map(({ leg, meta, world, dir, fixture, artifact, evalId }) => {
    const missing =
      artifact !== undefined ? null : dir === undefined ? "job-missing" : "eval-missing";
    const startedAt = artifact?.startedAt ?? null;
    const completedAt = artifact?.completedAt ?? null;
    const { outcome, gap_reason } = missing
      ? { outcome: "gap", gap_reason: missing }
      : classifyOutcome(artifact);
    const measurements = missing
      ? { metrics_version: METRICS_VERSION, metrics: {}, failures: [] }
      : deriveAttemptMetrics(artifact, { world });
    return {
      schema_version: RECORD_SCHEMA_VERSION,
      github_run_id: String(githubRunId),
      run_attempt: runAttempt,
      fixture: leg.fixture,
      eval_id: evalId,
      model_id: leg.model_id,
      model_slot: leg.model_name,
      model_release: leg.kind === "mock" ? null : (releases.get(leg.model_id) ?? null),
      // Framework-scope metrics trend per model class, never per model.
      model_class: leg.kind,
      world: leg.world,
      attempt: leg.attempt,
      fixture_digest: fixture.digest,
      sha: plan.sha,
      eve_version: artifact?.result?.runtimeIdentity?.eveVersion ?? null,
      runner_os: meta?.runner_os ?? null,
      missing,
      verdict: artifact?.verdict ?? null,
      assertions: (artifact?.assertions ?? []).map(({ name, severity, score, passed }) => ({
        name,
        severity,
        score,
        passed,
      })),
      error: artifact?.error ?? null,
      outcome,
      gap_reason: gap_reason ?? null,
      ...measurements,
      started_at: startedAt,
      completed_at: completedAt,
      duration_ms:
        startedAt !== null && completedAt !== null
          ? Date.parse(completedAt) - Date.parse(startedAt)
          : null,
      artifact_path: dir === undefined ? null : legArtifactPath(leg),
    };
  });
  return { records, excluded };
}

/**
 * False only when the eval made model calls and none used `modelId`. An eval
 * that never reached a model step stays, so its failure is recorded.
 */
function ranOnModel(artifact, modelId) {
  // Runners before eve 0.70.0 derive no `models`; their step events name them.
  const models =
    artifact.result?.derived?.models ??
    (artifact.result?.sessions ?? []).flatMap((session) =>
      (session.events ?? [])
        .filter((event) => event.type === "step.started")
        .map((event) => event.data?.modelId)
        .filter((id) => typeof id === "string"),
    );
  return models.length === 0 || models.includes(modelId);
}

if (isMainModule(import.meta.url)) {
  const [planPath, legsDir, out] = cliArgs("records", "<plan.json> <legs-dir> <records.jsonl>");
  const { records, excluded } = buildRecords(recordInput(planPath, legsDir, readLegs));
  writeRecords(out, records, "records");
  if (excluded.length > 0) {
    console.error(
      `Excluded ${excluded.length} live-leg evals whose model steps never used the leg's model:`,
    );
    for (const { leg_id, eval_id } of excluded) console.error(`  ${leg_id} ${eval_id}`);
  }
}
