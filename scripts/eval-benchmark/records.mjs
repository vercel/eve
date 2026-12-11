// Derives records.jsonl from the run legs' uploaded artifacts. Each leg
// artifact (downloaded to <legs-dir>/benchmark-leg-<leg_id>/) holds:
//
//   meta.json      { leg_id, sha, runner_os } written by the run job
//   expected.json  `eve eval --list --json` under the leg's tag filters
//   run/           the leg's single `.eve/evals/<timestamp>` tree
//   world/         the world probe: <sessionId>.json workflow event logs
//                  (export-world.mjs), when the leg exported one
//   probes/        run-level probes (framework-records.mjs), when the leg ran any
//
// Each record is one attempt of one eval on one model and world, keyed by
// (github_run_id, run_attempt, fixture, eval_id, model_id, world, attempt).
// Model-scope metrics are comparable across runs when (eval_id,
// fixture_digest, model_id, model_release, world) match; framework-scope
// metrics when (eval_id, fixture_digest, world, runner_os, model_class) match.
// Planned legs that uploaded nothing, and expected evals with no result,
// become `missing` records (outcome "gap") so coverage stays honest.
//
// Each attempt also carries the standard metric set (latency, attribution,
// cost, tokens, counts, reliability) derived from its eval detail artifact by
// scripts/eval-metrics/standard.mjs, and an outcome from
// scripts/eval-metrics/gaps.mjs that separates infrastructure gaps (provider
// outages, timeouts before any model step) from real failures. A metric that
// can't be derived is `unavailable` or `not-applicable` with a reason, never
// zero.
//
// The world probe feeds the `durability.*` metrics; an eval on a leg without
// one records them as unavailable.
//
// A live leg's eval whose model steps all ran on another model (fixtures script
// some delegation evals with eve's mock models) says nothing about the leg's
// model, so it is excluded; the mock track still measures it.
//
// Usage: node scripts/eval-benchmark/records.mjs <plan.json> <legs-dir> <records.jsonl>
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CPU_TOP_FRAMES_FILE,
  deriveLegCpuTopFrames,
  readCpuProfileProbe,
} from "../eval-metrics/cpu-profile.mjs";
import { classifyOutcome } from "../eval-metrics/gaps.mjs";
import {
  METRICS_VERSION,
  collectAttemptPhaseOccurrences,
  deriveAttemptMetrics,
  listEvalArtifacts,
} from "../eval-metrics/standard.mjs";

export const RECORD_SCHEMA_VERSION = 1;
export const LEG_ARTIFACT_PREFIX = "benchmark-leg-";

/** Map downloaded leg directories onto planned legs, rejecting anything unplanned. */
export function readLegs(plan, legsDir) {
  const planned = new Map(plan.legs.map((leg) => [leg.leg_id, leg]));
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
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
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
      cpuProfile: readCpuProfileProbe(join(dir, "probes")),
      expected: existsSync(expectedPath)
        ? JSON.parse(readFileSync(expectedPath, "utf8")).map((entry) => entry.id)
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
    const run = JSON.parse(readFileSync(join(dir, name), "utf8"));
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

/**
 * @param {{
 *   plan: any,
 *   legs: ReturnType<typeof readLegs>,
 *   githubRunId: string,
 *   runAttempt: number,
 * }} input
 */
export function buildRecords({ plan, legs, githubRunId, runAttempt }) {
  const excluded = [];
  const fixtures = new Map(plan.registry.fixtures.map((fixture) => [fixture.name, fixture]));
  const releases = new Map(plan.registry.models.map((model) => [model.id, model.release]));
  const attempts = [];
  const cpuTopFrames = [];
  for (const { leg, dir, meta, expected, world, cpuProfile } of legs) {
    const fixture = fixtures.get(leg.fixture);
    const artifacts = dir === undefined ? [] : listEvalArtifacts(join(dir, "run"));
    const results = new Map(
      artifacts.map((path) => {
        const artifact = JSON.parse(readFileSync(path, "utf8"));
        return [artifact.id, artifact];
      }),
    );
    const missingReason = dir === undefined ? "job-missing" : "eval-missing";
    const expectedIds = expected ?? fixture.eval_ids;
    const legArtifacts = [];
    for (const evalId of new Set([...expectedIds, ...results.keys()])) {
      const artifact = results.get(evalId);
      if (leg.kind === "live" && artifact !== undefined && !ranOnModel(artifact, leg.model_id)) {
        excluded.push({ leg_id: leg.leg_id, eval_id: evalId });
        continue;
      }
      if (artifact !== undefined) legArtifacts.push(artifact);
      attempts.push({
        leg,
        meta,
        evalId,
        artifact,
        world,
        cpuProfile,
        missingReason,
      });
    }
    if (cpuProfile?.status === "ready" && dir !== undefined) {
      const phaseOccurrencesByPhase = new Map();
      for (const artifact of legArtifacts) {
        for (const [phaseName, list] of collectAttemptPhaseOccurrences(artifact)) {
          const existing = phaseOccurrencesByPhase.get(phaseName) ?? [];
          existing.push(...list);
          phaseOccurrencesByPhase.set(phaseName, existing);
        }
      }
      const summary = deriveLegCpuTopFrames({
        cpuProfile,
        leg,
        sha: plan.sha,
        phaseOccurrencesByPhase,
      });
      if (summary !== undefined) cpuTopFrames.push({ leg, dir, summary });
    }
  }

  const records = attempts.map(
    ({ leg, meta, evalId, artifact, world, cpuProfile, missingReason }) => {
      const startedAt = artifact?.startedAt ?? null;
      const completedAt = artifact?.completedAt ?? null;
      const { outcome, gap_reason } =
        artifact === undefined
          ? { outcome: "gap", gap_reason: missingReason }
          : classifyOutcome(artifact);
      const { metrics_version, metrics, failures } =
        artifact === undefined
          ? { metrics_version: METRICS_VERSION, metrics: {}, failures: [] }
          : deriveAttemptMetrics(artifact, { world, cpuProfile });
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
        fixture_digest: fixtures.get(leg.fixture).digest,
        sha: plan.sha,
        eve_version: artifact?.result?.runtimeIdentity?.eveVersion ?? null,
        runner_os: meta?.runner_os ?? null,
        missing: artifact === undefined ? missingReason : null,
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
        metrics_version,
        metrics,
        failures,
        started_at: startedAt,
        completed_at: completedAt,
        duration_ms:
          startedAt !== null && completedAt !== null
            ? Date.parse(completedAt) - Date.parse(startedAt)
            : null,
        artifact_path: missingReason === "job-missing" ? null : legArtifactPath(leg),
      };
    },
  );
  return { records, excluded, cpuTopFrames };
}

/** Write each leg's derived `probes/cpu-top-frames.json` atomically. */
export function writeCpuTopFrames(cpuTopFrames) {
  for (const { dir, summary } of cpuTopFrames) {
    const probesDir = join(dir, "probes");
    mkdirSync(probesDir, { recursive: true });
    const target = join(probesDir, CPU_TOP_FRAMES_FILE);
    const tmp = join(probesDir, `${CPU_TOP_FRAMES_FILE}.tmp.${process.pid}`);
    writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`);
    renameSync(tmp, target);
  }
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [planPath, legsDir, outPath] = process.argv.slice(2);
  if (outPath === undefined) {
    console.error(
      "Usage: node scripts/eval-benchmark/records.mjs <plan.json> <legs-dir> <records.jsonl>",
    );
    process.exit(1);
  }
  const githubRunId = process.env.GITHUB_RUN_ID;
  const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? "1");
  if (githubRunId === undefined)
    throw new Error("GITHUB_RUN_ID is required to key benchmark records.");
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  const { records, excluded, cpuTopFrames } = buildRecords({
    plan,
    legs: readLegs(plan, legsDir),
    githubRunId,
    runAttempt,
  });
  writeFileSync(outPath, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  writeCpuTopFrames(cpuTopFrames);
  const missing = records.filter((record) => record.missing !== null).length;
  console.error(
    `Wrote ${records.length} records (${missing} missing) to ${outPath}` +
      (cpuTopFrames.length > 0 ? ` and ${cpuTopFrames.length} CPU top-frames summaries.` : "."),
  );
  if (excluded.length > 0) {
    console.error(
      `Excluded ${excluded.length} live-leg evals whose model steps never used the leg's model:`,
    );
    for (const { leg_id, eval_id } of excluded) console.error(`  ${leg_id} ${eval_id}`);
  }
}
