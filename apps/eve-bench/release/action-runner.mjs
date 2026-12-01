#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { access, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cliFailure, isMain } from "./cli.mjs";

import { createLogUpdate } from "log-update";
import { promisify } from "node:util";

import { createApp } from "capable-kit";

import { app as defaultApp, createDefinition } from "../src/app.ts";
import { renderDimensionSections } from "../src/core/dimension-tables.ts";
import { REASONING_LEVELS } from "../src/core/harness.ts";
import { HARNESSES } from "../src/core/harness-names.ts";
import { isMeasured } from "../src/core/measurement.ts";
import { contenderModels, describeEve, describeModels } from "../src/core/recorded-models.ts";
import { modelVersionKey, resolveModelVersion } from "../src/core/model-version.ts";
import { summarizeOverhead } from "../src/core/overhead.ts";
import { aggregateTasks, renderPerformanceDetails, renderTaskTable } from "../src/core/report.ts";
import { canPoolResults, poolJobResults } from "../src/core/result-pool.ts";
import { ELIGIBLE_PUBLISH_EVENTS } from "../src/core/result-store.ts";
import { isRemoteEveSpec } from "../src/core/subject-eve.ts";
import { LocalJobBackend } from "../src/execution/local.ts";
import { resultStoreToken, RESULT_STORE_TOKEN_ENV } from "../src/execution/vercel-blob.ts";
import { VercelSandboxJobBackend } from "../src/execution/vercel-sandbox.ts";
import { jobDir, selectTasks } from "../src/options.ts";
import {
  commentMarkdown,
  comparable,
  comparisonColumns,
  CONTENDER_ROLES,
  datasetLabel,
  diagnosticEntries,
  failureSection,
  escape,
  EVE_FAMILY,
  link,
  modelLabel,
  renderComparedInputs,
  renderDiagnosticEntry,
  renderOverheadSection,
  trialName,
} from "./comment.mjs";
import { ArchiveRejectedError, extractTrialArchive } from "./trial-archive.mjs";

export { commentMarkdown, diagnosticEntries, EVE_FAMILY, HARNESSES, trialName };

const DEFAULT_SANDBOX_VCPUS = 4;
const execFileAsync = promisify(execFile);
const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
// Every name a trial, result, or contender can carry: base harnesses and `<harness>.cpuprof`.
const harnesses = new Set(HARNESSES);
const STORE_UNAVAILABLE_ISSUE = `The result store is not configured (${RESULT_STORE_TOKEN_ENV}); no stored baselines or references were compared.`;
export const KNOWN_INPUTS = new Set([
  "harness",
  "eve",
  "agentRepository",
  "agentRef",
  "agentPaths",
  "model",
  "dataset",
  "cohort",
  "task",
  "attempts",
  "concurrency",
  "vcpus",
  "nativeBuild",
  "reasoning",
  "execution",
  "executionId",
  "prepare",
  "publish",
  "template",
  "keepTemplate",
  "contenders",
  "output",
  "runnerRevision",
]);

export function validateConfig(input) {
  for (const key of Object.keys(input))
    if (!KNOWN_INPUTS.has(key))
      throw new Error(
        `unknown option --${key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`,
      );
  requireStrings(input, ["harness", "model", "output", "runnerRevision"]);
  if (!input.dataset && !input.cohort) throw new Error("dataset or cohort is required");
  const harnessList = parseHarnesses(input.harness);
  const needsAgent = usesAgentSource(harnessList);
  const execution = input.execution ?? "vercel-sandbox";
  if (!["local", "vercel-sandbox"].includes(execution))
    throw new Error("execution must be local or vercel-sandbox");
  if (input.prepare && execution !== "local") throw new Error("prepare requires local execution");
  // Local execution runs one docker job through jobs.start; bin/run.mjs repeats this check with the same message.
  if (execution === "local" && harnessList.length > 1)
    throw new Error(
      `--execution local runs exactly one harness; pass --execution vercel-sandbox to run ${harnessList.join(", ")} together.`,
    );
  if (
    input.eve &&
    !isRemoteEveSpec(input.eve) &&
    !(execution === "local" && harnessList.includes("eve") && input.eve === "prebuilt")
  ) {
    throw new Error(
      "eve must be installed, latest, an exact published version, a https://pkg.eve.dev/.../eve.tgz URL, or prebuilt (local eve only)",
    );
  }
  const agentPaths = parseAgentPaths(input.agentPaths);
  if (needsAgent) {
    const agents = harnessList.filter((name) => EVE_FAMILY.has(name)).join(", ");
    requireStrings(input, ["agentRef", "agentRepository"], ` for ${agents}`);
    if (!agentPaths.length) throw new Error(`agentPaths is required for ${agents}`);
    if (!/^[\w.-]+\/[\w.-]+$/u.test(input.agentRepository))
      throw new Error("agent-repository must be owner/repository");
    if (!/^[0-9a-f]{40}$/u.test(input.agentRef))
      throw new Error("agent-ref must be an immutable 40-character commit SHA");
  } else {
    for (const key of ["agentRef", "agentRepository", "agentPaths"])
      if (input[key]) throw new Error(`${key} only applies to the eve harness`);
  }
  if (!/^[0-9a-f]{40}$/u.test(input.runnerRevision))
    throw new Error("runner-revision must be an immutable 40-character commit SHA");
  if (!isRelativePath(input.output))
    throw new Error("output must be a relative path within the caller workspace");
  const values = Object.fromEntries(
    Object.entries(scalarOptions).map(([key, parse]) => [key, parse(input[key], key)]),
  );
  const { executionId, template, keepTemplate } = values;
  if ((template || keepTemplate) && execution !== "vercel-sandbox")
    throw new Error("template and keep-template require vercel-sandbox execution");
  if (template && harnessList.length > 1)
    throw new Error(
      "template can only be reused for a single harness: snapshots are keyed by harness",
    );
  const contenders = parseContenders(input.contenders ?? "");
  const { agentRef, agentRepository, ...rest } = input;
  return {
    ...rest,
    harnesses: harnessList,
    agentPaths,
    agentPath: agentPaths[0],
    execution,
    executionId,
    ...values,
    contenders,
    eve: input.eve || "installed",
    ...(needsAgent ? { agentRef, agentRepository } : {}),
  };
}

function requireStrings(input, keys, suffix = "") {
  for (const key of keys)
    if (typeof input[key] !== "string" || !input[key])
      throw new Error(`${key} is required${suffix}`);
}

function isRelativePath(path) {
  return !isAbsolute(path) && !path.split(/[\\/]/u).includes("..");
}

const numberOption = (fallback, max) => (input, key) => {
  const value = Number(input ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`${key} must be an integer from 1 to ${max}`);
  return value;
};

const flagOption =
  (key, allowEmpty = false) =>
  (value) => {
    if (value === undefined || (allowEmpty && value === "")) return false;
    if (![true, false, "true", "false"].includes(value))
      throw new Error(`${key} must be true or false`);
    return value === true || value === "true";
  };

const choice = (values, message) => (value) => {
  if (!values.includes(value)) throw new Error(message);
  return value;
};

const optionalPattern = (pattern, message) => (value) => {
  if (!value) return undefined;
  if (!pattern.test(value)) throw new Error(message);
  return value;
};

const chooseReasoning = choice(
  REASONING_LEVELS,
  `reasoning must be one of ${REASONING_LEVELS.join(", ")}`,
);
const choosePublish = choice(["auto", "true", "false"], "publish must be auto, true, or false");
const scalarOptions = {
  attempts: numberOption(1, 10),
  concurrency: numberOption(4, 16),
  vcpus: numberOption(DEFAULT_SANDBOX_VCPUS, 8),
  nativeBuild: flagOption("native-build"),
  reasoning: (value) => chooseReasoning(value || "high"),
  publish: (value) => choosePublish(value === undefined || value === "" ? "auto" : String(value)),
  executionId: optionalPattern(
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u,
    "execution-id must use 1-64 letters, digits, dots, underscores, or hyphens",
  ),
  template: optionalPattern(
    /^[A-Za-z0-9_.:-]{1,128}$/u,
    "template must be a Vercel Sandbox snapshot ID",
  ),
  keepTemplate: flagOption("keep-template", true),
};

const commaList = (text) =>
  text
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);

/**
 * Contenders named by the caller for the comment's ranking tables: `<harness>@head` (the live run
 * at agent-ref), `<harness>@baseline` (its stored baseline), `<harness>@store` (a store reference),
 * or a bare `<harness>` (its live run). Distinct, order preserved; empty means every column.
 */
export function parseContenders(value) {
  if (typeof value !== "string" || value.length > 400)
    throw new Error("contenders must be a comma-separated list");
  const forms = "<harness>, <harness>@head, <harness>@baseline, or <harness>@store";
  const tokens = commaList(value);
  for (const token of tokens) {
    const [harness, suffix, ...extra] = token.split("@");
    if (
      extra.length ||
      !harnesses.has(harness) ||
      (suffix !== undefined && !Object.hasOwn(CONTENDER_ROLES, suffix))
    ) {
      throw new Error(
        `invalid contender ${token}: expected ${forms} with a known harness (${HARNESSES.join(", ")})`,
      );
    }
  }
  return [...new Set(tokens)];
}

function parseAgentPaths(pathsValue) {
  if (pathsValue === undefined || pathsValue === "") return [];
  let paths = pathsValue;
  if (typeof pathsValue === "string") {
    const trimmed = pathsValue.trim();
    try {
      paths = trimmed.startsWith("[") ? JSON.parse(trimmed) : [trimmed];
    } catch {
      throw new Error("agent-paths must be a JSON array");
    }
  }
  if (!Array.isArray(paths) || paths.length > 1)
    throw new Error("agent-paths must contain a single agent directory");
  const [path] = paths;
  if (paths.length && (typeof path !== "string" || !path || !isRelativePath(path)))
    throw new Error("agent-paths[0] must be a path within the source repository");
  return paths;
}

/** Harness list from a comma-separated string: known names, distinct, order preserved. */
export function parseHarnesses(value) {
  if (typeof value !== "string" || value.length > 200)
    throw new Error("harness must be a comma-separated list of harness names");
  const names = commaList(value);
  if (!names.length) throw new Error(`harness is required (one of ${HARNESSES.join(", ")})`);
  for (const name of names) {
    if (!harnesses.has(name))
      throw new Error(`unknown harness: ${name} (expected one of ${HARNESSES.join(", ")})`);
  }
  if (new Set(names).size !== names.length) throw new Error("harness names must be distinct");
  return names;
}

export function usesAgentSource(harnessList) {
  return harnessList.some((name) => EVE_FAMILY.has(name));
}

const FAILED_STATES = ["failed", "cancelled", "timed_out", "incomplete"];

/**
 * One status for the renderer across every harness job: counts summed, trials tagged with their
 * harness. Each job that ended without completing is listed in `failures`, naming its harness;
 * the other jobs keep running. `settled` is true once every job is terminal. The merged state is
 * `completed` only when every job completed, and `failed` when every job is terminal but some failed.
 */
export function mergeStatuses(jobs, statuses) {
  const states = statuses.map((status) => status?.state);
  const settled = states.every(
    (state) => state === "completed" || state === undefined || FAILED_STATES.includes(state),
  );
  const multiHarness = jobs.length > 1;
  const merged = {
    job: jobs[0]?.job ?? "",
    state: states.every((state) => state === "completed")
      ? "completed"
      : settled
        ? "failed"
        : "running",
    done: 0,
    total: 0,
    failed: 0,
    running: [],
    trials: [],
    finished: [],
    harnesses: jobs.map((entry) => entry.harness),
  };
  const failures = [];
  let provisioning;
  for (const [index, { harness, job }] of jobs.entries()) {
    const status = statuses[index];
    if (!status || FAILED_STATES.includes(status.state)) {
      const reason = status
        ? (status.error ?? `Benchmark job ${status.state}`)
        : `Benchmark job disappeared: ${job}`;
      failures.push({ harness, message: `${harness}: ${reason}` });
    }
    if (!status) continue;
    merged.done += status.done;
    merged.total += status.total;
    merged.failed += status.failed ?? 0;
    merged.running.push(
      ...(status.running ?? []).map((name) => (multiHarness ? `${harness}/${name}` : name)),
    );
    for (const key of ["trials", "finished"])
      merged[key].push(...(status[key] ?? []).map((trial) => ({ ...trial, harness })));
    if (index === 0 && status.template) merged.template = status.template;
    if (isProvisioning(status.state)) provisioning ??= status;
  }
  if (!settled && provisioning && !states.includes("running")) {
    merged.state = "provisioning";
    for (const key of ["phase", "phaseStartedAt"])
      if (provisioning[key]) merged[key] = provisioning[key];
  }
  return { ...merged, multiHarness, settled, failures };
}

/** Whether this run publishes its results: explicit `true`/`false`, or `auto` for trusted events only. */
export function shouldPublish(publish, eventName) {
  if (publish === "true") return true;
  if (publish === "false") return false;
  return ELIGIBLE_PUBLISH_EVENTS.has(eventName ?? "");
}

/** Start request for one harness. Only eve-family harnesses read the agent checkout; the rest ignore it. */
export function harnessRequest(config, harness, selection, job, workspace = process.cwd()) {
  const agent = localAgent(config, workspace);
  return {
    job,
    harness,
    model: config.model,
    eve: config.eve,
    ...(agent ? { agent } : {}),
    ...datasetInput(config),
    ...(config.task ? { tasks: [config.task] } : {}),
    attempts: config.attempts,
    concurrency: config.concurrency,
    nativeBuild: config.nativeBuild,
    reasoning: config.reasoning,
    selection,
  };
}

function datasetInput(config) {
  return config.cohort ? { cohort: config.cohort } : { dataset: config.dataset };
}

function localAgent(config, workspace) {
  return config.execution === "local" && config.agentPath
    ? resolve(workspace, config.agentPath)
    : undefined;
}

export function resultPath(harness) {
  return `jobs/${harness}/result.json`;
}

export function referencePath(harness) {
  return `jobs/references/${harness}/result.json`;
}

export function baselinePath(harness) {
  return `jobs/baselines/${harness}/result.json`;
}

/**
 * Manifest for a run of one or more harnesses. `results` lists every live harness; store
 * baselines and references are recorded per harness. `harness` names the first harness for
 * consumers that expect one identity.
 */
export function buildManifest(config, results, store = emptyStore()) {
  const harnessList = config.harnesses ?? [results[0]?.harness].filter(Boolean);
  const first = results.find((result) => result?.harness === harnessList[0]) ?? results[0];
  const references = store.references
    .filter((entry) => !harnessList.includes(entry.harness))
    .map((entry) => ({ harness: entry.harness, entry, result: referencePath(entry.harness) }));
  const baselines = Object.fromEntries(
    Object.entries(store.baselines ?? {})
      .filter(([, entry]) => entry)
      .map(([harness, entry]) => [harness, { harness, entry, result: baselinePath(harness) }]),
  );
  const compared = harnessList.length > 1 || references.length > 0;
  return {
    schemaVersion: "5",
    mode: compared
      ? Object.keys(baselines).length
        ? "baseline-and-harness-comparison"
        : "harness-comparison"
      : Object.keys(baselines).length
        ? "baseline-comparison"
        : "measurement",
    harnesses: harnessList,
    results: Object.fromEntries(harnessList.map((harness) => [harness, resultPath(harness)])),
    ...(references.length ? { references } : {}),
    executionTopology:
      config.execution === "local" ? "local-docker-per-trial" : "vercel-sandbox-per-trial",
    runnerRevision: config.runnerRevision,
    source: config.agentRepository ? agentSource(config) : null,
    dataset: first?.dataset ?? null,
    task: config.task || null,
    cohort: config.cohort || null,
    attempts: config.attempts,
    concurrency: config.concurrency,
    ...(config.execution === "local" ? {} : { vcpus: config.vcpus }),
    nativeBuild: config.nativeBuild,
    model: config.model,
    modelVersion: results.map((result) => result?.provenance?.modelVersion).find(Boolean) ?? null,
    contenders: config.contenders ?? [],
    template:
      results.map((result) => result?.provenance?.execution?.template).find(Boolean) ?? null,
    baselines,
    store: { status: store.status, issues: store.issues },
  };
}

class PublishError extends Error {}

function emptyStore(status = "unavailable", issues = []) {
  return { status, baselines: {}, baselinePools: {}, references: [], issues, published: {} };
}

export function checkCompatibility(baseline, candidate) {
  if (!baseline || typeof baseline !== "object" || !Array.isArray(baseline.trials)) {
    return { compatible: false, issues: ["baseline is not a valid JobResult"] };
  }
  const issues = [];
  for (const key of ["name", "version", "commit"])
    if (baseline.dataset?.[key] !== candidate.dataset?.[key]) issues.push(`dataset ${key} differs`);
  if (baseline.harness !== candidate.harness) issues.push("harness differs");
  if (baseline.model !== candidate.model) issues.push("model/settings differ");
  if ((baseline.contender ?? null) !== (candidate.contender ?? null))
    issues.push("contender (agent and agent-env) differs");
  // `none` resolves no catalog release (see run), so only a named model has a version to match.
  if (baseline.model !== "none" || candidate.model !== "none") {
    if (!baseline.provenance?.modelVersion) issues.push("baseline model version is not recorded");
    else if (
      modelVersionKey(baseline.provenance.modelVersion) !==
      modelVersionKey(candidate.provenance?.modelVersion)
    )
      issues.push("model version differs");
  }
  const bp = baseline.provenance;
  const cp = candidate.provenance;
  if (!bp || !cp) issues.push("result provenance is missing");
  const pooledBaseline = Array.isArray(bp?.pooledRuns) && bp.pooledRuns.length > 1;
  if (bp && cp) {
    const candidateAttempts = cp.execution?.attempts;
    const attemptsMatch = pooledBaseline
      ? bp.pooledRuns.every((run) => run.attempts === candidateAttempts)
      : bp.execution?.attempts === candidateAttempts;
    if (!attemptsMatch) issues.push("execution attempts differs");
    for (const key of ["nativeBuild", "topology", "snapshot", "vcpus"])
      if (bp.execution?.[key] !== cp.execution?.[key]) issues.push(`execution ${key} differs`);
    // Only declared settings gate a baseline; build keys, source hashes, runner revision, and timings
    // in provenance.harness are recorded for tracing and must not invalidate older results.
    if (!bp.harnessSettings || !cp.harnessSettings)
      issues.push("harness settings are not recorded");
    else if (stable(bp.harnessSettings) !== stable(cp.harnessSettings))
      issues.push(
        `harness settings differ (${settingsDifference(bp.harnessSettings, cp.harnessSettings)})`,
      );
    if (stable(bp.verifiers) !== stable(cp.verifiers)) issues.push("verifier identity differs");
    if (Boolean(bp.subjectEve) !== Boolean(cp.subjectEve)) {
      issues.push("subject eve provenance mismatch");
    } else if ((bp.subjectEve && !bp.subjectEve.spec) || (cp.subjectEve && !cp.subjectEve.spec)) {
      issues.push("subject eve spec is missing");
    }
    // A baseline is "the same harness at another agent revision"; run references are recorded, not gated.
    if (!bp.source?.revision) issues.push("baseline source revision is missing");
    if (bp.source?.path !== cp.source?.path) issues.push("agent source path differs");
    if (!cp.source?.revision) issues.push("candidate source revision is missing");
  }
  const candidateExpected = cp?.execution?.attempts ?? candidate.summary?.attempts;
  const baselineExpected = pooledBaseline
    ? (bp?.execution?.attempts ?? baseline.summary?.attempts)
    : candidateExpected;
  for (const [label, result, expectedAttempts] of [
    ["baseline", baseline, baselineExpected],
    ["candidate", candidate, candidateExpected],
  ]) {
    const seen = new Set();
    for (const trial of result.trials ?? []) {
      const key = `${trial.task}\0${trial.attempt}`;
      if (seen.has(key))
        issues.push(`${label} has duplicate measurement ${trial.task}#${trial.attempt}`);
      seen.add(key);
      if (!Number.isFinite(trial.reward))
        issues.push(`${label} has incomplete measurement ${trial.task}#${trial.attempt}`);
      // A skipped agent, or one that failed before reaching the model, is not a measurement (isMeasured).
      else if (!isMeasured(trial))
        issues.push(`${label} has invalid agent outcome ${trial.task}#${trial.attempt}`);
      if (trial.model !== result.model || trial.harness !== result.harness)
        issues.push(`${label} trial identity differs for ${trial.task}#${trial.attempt}`);
    }
    const tasks = Object.keys(cp?.verifiers ?? {}).sort();
    for (const task of tasks)
      for (let attempt = 1; attempt <= expectedAttempts; attempt++)
        if (!seen.has(`${task}\0${attempt}`)) issues.push(`${label} is missing ${task}#${attempt}`);
    for (const trial of result.trials ?? [])
      if (!tasks.includes(trial.task)) issues.push(`${label} has unexpected task ${trial.task}`);
  }
  return { compatible: issues.length === 0, issues: [...new Set(issues)] };
}

/** Trials that are not measurements (see isMeasured); a timeout or zero score is still measured. */
export function incompleteTrials(result) {
  return (result.trials ?? []).filter((trial) => !isMeasured(trial));
}

/**
 * One harness assessed against its stored baseline (when any): status, deltas, and issues.
 * `measured` means a complete, valid measurement without a comparable baseline. A stored
 * baseline that does not match (or cannot be read) is a note: it never changes the live verdict.
 */
export function assessHarness(
  manifest,
  result,
  baseline = null,
  deltas = null,
  compatibility = null,
) {
  const incomplete = incompleteTrials(result);
  const tasks = aggregateTasks(result);
  const coverageIssues = measurementCoverage(manifest, result);
  const incompleteCoverage =
    incomplete.length > 0 ||
    coverageIssues.length > 0 ||
    tasks.length === 0 ||
    tasks.some((task) => task.score === null);
  const issues = incomplete.map(
    (trial) =>
      `${result.harness} measurement ${trial.task}#${trial.attempt} is incomplete${trial.error ? `: ${trial.error}` : ""}`,
  );
  issues.push(...coverageIssues.map((issue) => `${result.harness}: ${issue}`));
  if (incompleteCoverage && !issues.length)
    issues.push(`${result.harness} task/attempt coverage is incomplete`);
  const status = incompleteCoverage
    ? "incomplete"
    : baseline && compatibility?.compatible
      ? "comparable"
      : "measured";
  if (compatibility && !compatibility.compatible)
    issues.push(
      ...compatibility.issues.map((issue) => `${result.harness} baseline not compared: ${issue}`),
    );
  return {
    harness: result.harness,
    result,
    baseline,
    deltas: compatibility?.compatible ? deltas : null,
    compatibility,
    status,
    issues,
  };
}

/** Combined report over every live harness, keyed by harness name in the given order. */
export function buildReport(manifest, assessments) {
  const list = Array.isArray(assessments) ? assessments : [assessments];
  const byHarness = (value) =>
    Object.fromEntries(list.map((assessment) => [assessment.harness, value(assessment)]));
  const statuses = list.map((assessment) => assessment.status);
  const status = statuses.includes("incomplete")
    ? "incomplete"
    : statuses.includes("incompatible")
      ? "incompatible"
      : statuses.includes("comparable") || list.length > 1 || manifest.references?.length
        ? "comparable"
        : "measured";
  return {
    schemaVersion: "5",
    mode: manifest.mode,
    status,
    manifest,
    harnesses: list.map((assessment) => assessment.harness),
    results: byHarness((assessment) => assessment.result),
    assessments: byHarness(({ status, baseline, deltas, compatibility }) => ({
      status,
      baseline,
      deltas,
      compatibility,
    })),
    // Per-trial values stay on each trial in `results`; this is their per-harness summary.
    overhead: byHarness(({ result }) => summarizeOverhead(result.trials ?? [])),
    issues: list.flatMap((assessment) => assessment.issues),
    store: emptyStore(manifest.store?.status ?? "unavailable", manifest.store?.issues ?? []),
  };
}

/**
 * Compares the live results through jobs.compare, then adds each stored reference that matches
 * their controls. Only live-vs-live incompatibility makes the comparison incompatible; a stored
 * reference that cannot be read or does not match is dropped with a note naming why.
 */
async function compareResults(manifest, results, output, capabilities) {
  const compare = async (jobs) =>
    JSON.parse(await capabilities.jobs.compare({ jobs, format: "json" }));
  const references = (manifest.references ?? []).map((reference) => ({ ...reference }));
  const loaded = new Map();
  const notes = [];
  const drop = (reference, status, reason, job) => {
    Object.assign(reference, { status, reason, ...(job ? { job } : {}) });
    notes.push(`Reference ${reference.harness} not compared: ${reason}`);
  };
  for (const reference of references) {
    const directory = join(output, dirname(reference.result));
    const saved = await attemptRead(() => downloadResult(capabilities, reference.entry, directory));
    if (saved) loaded.set(reference, saved);
    else drop(reference, "invalid", "stored result is invalid or could not be read.");
  }
  const live = results.length > 1 ? await compare(results) : null;
  for (const [reference, saved] of loaded) {
    if (live && !live.compatible) {
      drop(reference, "not compared", "the live harnesses are incompatible.", saved.job);
    } else {
      const check = await compare([...results, saved]);
      if (check.compatible) continue;
      const reason = check.issues
        .filter((issue) => !(live?.issues ?? []).includes(issue))
        .join(" ");
      drop(reference, "incompatible", reason || "controls differ.", saved.job);
    }
    loaded.delete(reference);
  }
  let comparison = live;
  if (loaded.size) {
    const check = await compare([...results, ...loaded.values()]);
    if (check.compatible) comparison = check;
    for (const [reference, { job }] of loaded) {
      if (check.compatible) Object.assign(reference, { status: "loaded", job });
      else drop(reference, "incompatible", "it conflicts with another stored reference.", job);
    }
  }
  return {
    references,
    comparison,
    compatible: comparison?.compatible ?? true,
    issues: comparison?.issues ?? [],
    notes,
  };
}

async function attemptRead(read) {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

async function downloadResult(capabilities, entry, directory) {
  const { result } = await capabilities.results.download({
    pathname: entry.resultPathname,
    directory,
  });
  return result;
}

/** Same-harness baselines for every live harness plus store references for harnesses not run live. */
async function resolveStore(config, dataset, capabilities, env, modelVersion) {
  if (!resultStoreToken(env)) return emptyStore("unavailable", [STORE_UNAVAILABLE_ISSUE]);
  if (!config.agentRepository)
    return emptyStore("unavailable", [
      "The result store is keyed by agent repository; runs without an eve-family harness are not compared with stored results.",
    ]);
  const store = emptyStore("resolved");
  const seen = new Map();
  try {
    for (const harness of config.harnesses) {
      const resolution = await capabilities.results.resolve({
        repository: config.agentRepository,
        dataset: { name: dataset.name, version: dataset.version },
        model: config.model,
        harness,
        candidateRevision: config.agentRef,
        ...(modelVersion ? { modelVersion } : {}),
      });
      store.baselines[harness] = resolution.baseline;
      store.baselinePools[harness] =
        resolution.baselinePool ?? (resolution.baseline ? [resolution.baseline] : []);
      store.issues.push(...resolution.issues.filter((issue) => !store.issues.includes(issue)));
      for (const entry of resolution.references) {
        if (config.harnesses.includes(entry.harness)) continue;
        const known = seen.get(entry.harness);
        if (!known || Date.parse(entry.publishedAt) > Date.parse(known.publishedAt))
          seen.set(entry.harness, entry);
      }
    }
    store.references = [...seen.values()].sort((a, b) => a.harness.localeCompare(b.harness));
    return store;
  } catch {
    return emptyStore("failed", [
      "The result store could not be queried; no stored baselines or references were compared.",
    ]);
  }
}

/** Which stored agents this run will be compared with; empty when the store is unavailable. */
function headerAgents(store) {
  return {
    baselines: Object.entries(store.baselines)
      .filter(([, entry]) => entry)
      .map(([harness]) => harness),
    references: store.references.map((entry) => entry.harness),
  };
}

export function templateDisposition(template) {
  return template.reused ? "reused" : template.kept ? "created, kept" : "created, deleted";
}

function storeEntryLine(label, entry) {
  return `- ${label}: ${escape(entry.source.revision)} (${link("run", entry.run.url)}), published ${escape(entry.publishedAt)}`;
}

export async function reportMarkdown(report) {
  const { harnesses, manifest, results, store } = report;
  const first = results[harnesses[0]];
  const multi = harnesses.length > 1;
  const paragraphs = [
    "# eve benchmark",
    `Status: **${escape(report.status)}**`,
    `${multi ? "Harnesses" : "Harness"}: ${harnesses.map(escape).join(", ")}`,
    `Model: ${escape(modelLabel(report, first))}`,
  ];
  for (const harness of harnesses) {
    const result = results[harness];
    const suffix = multi ? ` (${escape(harness)})` : "";
    const models = result && contenderModels(result);
    if (result?.contender) paragraphs.push(`Contender${suffix}: ${escape(result.contender)}`);
    if (models) paragraphs.push(`Recorded models${suffix}: ${escape(describeModels(models))}`);
    if (result?.provenance?.harnessSettings?.eve !== undefined)
      paragraphs.push(`Installed eve${suffix}: ${escape(describeEve(result))}`);
  }
  paragraphs.push(
    `Dataset: ${escape(datasetLabel(first))}`,
    `Runner: ${escape(first?.provenance?.runner?.revision ?? manifest.runnerRevision ?? "unknown")}`,
  );
  if (manifest.template)
    paragraphs.push(
      `Template: ${escape(manifest.template.snapshotId)} (${templateDisposition(manifest.template)})`,
    );
  if (manifest.source)
    paragraphs.push(
      `Source: ${escape(manifest.source.revision)} (${link("run", first?.provenance?.run?.url)})`,
    );
  const failure = failureSection(report);
  if (failure) return `${paragraphs.join("\n\n")}\n\n${failure.join("\n")}\n\n`;
  for (const harness of harnesses) {
    const { status, baseline, compatibility, deltas } = report.assessments?.[harness] ?? {
      status: report.status,
    };
    paragraphs.push(`<details><summary><b>${escape(harness)}</b> · ${escape(status)}</summary>`);
    if (baseline) {
      const { source, run } = baseline.provenance ?? {};
      const note = compatibility?.compatible ? "" : ", not compared: its controls differ";
      paragraphs.push(
        `Baseline: ${escape(source?.revision ?? "unknown")} (${link("baseline run", run?.url)})${note}`,
      );
    }
    paragraphs.push(
      renderTaskTable(
        results[harness],
        "markdown",
        status === "comparable" && deltas ? deltas : undefined,
      ),
      "</details>",
    );
  }
  const selected = harnesses.map((harness) => results?.[harness] ?? first).filter(Boolean);
  paragraphs.push(renderPerformanceDetails(selected.length > 1 ? selected : selected[0]));
  const feedback = selected.flatMap(({ harness, trials }) =>
    trials.flatMap((trial) =>
      trial.feedback
        ? [`- ${escape(trialName({ ...trial, harness }, multi))}: ${escape(trial.feedback)}`]
        : [],
    ),
  );
  if (feedback.length) paragraphs.push(feedback.join("\n"));
  paragraphs.push("## Result store", storeLines(store, harnesses).join("\n"));
  const columns = comparisonColumns(report);
  if (comparable(report, columns)) {
    paragraphs.push(renderDimensionSections(columns));
    const overhead = renderOverheadSection(columns);
    if (overhead) paragraphs.push(overhead);
  }
  if (report.comparison) paragraphs.push(renderComparedInputs(report).join("\n"));
  const diagnostics = diagnosticEntries(report.diagnostics ?? [], columns);
  if (diagnostics.length) {
    paragraphs.push("## Diagnostics");
    for (const [index, entry] of diagnostics.entries())
      paragraphs.push(renderDiagnosticEntry(report, entry, multi, index + 1));
  }
  const issues = report.issues.map((issue) => `- ${escape(issue)}`).join("\n");
  return `${paragraphs.join("\n\n")}\n${diagnostics.length ? "\n" : ""}${issues ? `\n${issues}\n` : ""}`;
}

function storeLines(store, harnesses) {
  const status = {
    failed: "unavailable (query failed)",
    skipped: "not consulted because the run did not complete",
  };
  const lines = [];
  if (store.status === "resolved") {
    for (const harness of harnesses) {
      const entry = store.baselines?.[harness];
      lines.push(
        entry
          ? storeEntryLine(`Baseline (${harness})`, entry)
          : `- Baseline (${escape(harness)}): none yet`,
      );
    }
    lines.push(
      ...(store.references.length
        ? store.references.map((entry) => storeEntryLine(`Reference ${entry.harness}`, entry))
        : ["- References: none yet"]),
    );
  } else {
    const note = Object.hasOwn(status, store.status) ? status[store.status] : "not configured";
    lines.push(`- Store: ${note}; no stored baselines or references.`);
  }
  const published = Object.entries(store.published ?? {}).map(
    ([harness, entry]) => `${escape(harness)} → ${escape(entry.pathname)}`,
  );
  return [...lines, `- Published: ${published.length ? published.join(", ") : "no"}`];
}

const logRoot = (config) => (config.execution === "local" ? "jobs" : "trials");

const DIAGNOSTIC_FILES = [
  "agent.log",
  "worker-stderr.log",
  "agent/events.ndjson",
  "agent/observability.ndjson",
  "verifier.log",
];

/** Trials worth investigating: incomplete, zero reward, or a failed agent. */
export function investigableTrials(result) {
  return (result.trials ?? []).filter(
    (trial) =>
      !Number.isFinite(trial.reward) || trial.reward === 0 || trial.agent?.status === "failed",
  );
}

export async function collectDiagnostics(config, results, output) {
  const entries = [];
  for (const result of results)
    for (const trial of investigableTrials(result)) {
      const harness = result.harness;
      // Local execution copies the job directory beside result.json; sandbox archives land under trials/<harness>.
      const directory = `${logRoot(config)}/${harness}/${trial.task}/${trial.attempt}`;
      const files = [];
      for (const file of DIAGNOSTIC_FILES) {
        try {
          await access(join(output, directory, file));
          files.push(file);
        } catch {}
      }
      entries.push({
        harness,
        task: trial.task,
        attempt: trial.attempt,
        status: trialStatusLabel(trial),
        directory,
        files,
        error: trial.error ?? null,
        note:
          trial.diagnostics && !trial.diagnostics.archived
            ? (trial.diagnostics.note ?? "logs were not archived")
            : null,
      });
    }
  return entries;
}

/** Each failed trial's full reason and the command that pulls its logs, for append-only output. */
export function failureDigest(report) {
  const lines = [];
  for (const entry of report.diagnostics ?? []) {
    lines.push(
      `✗ ${entry.harness}/${entry.task}#${entry.attempt} (${entry.status})${entry.error ? `: ${entry.error}` : ""}`,
    );
    if (entry.note) lines.push(`    ${entry.note}`);
    if (report.investigate)
      lines.push(
        `    ${report.investigate.command} --harness ${entry.harness} --task ${entry.task}`,
      );
  }
  return lines;
}

/** Why a finished run exits non-zero, so a red CI step always names its cause. */
export function exitReason(report) {
  if (!["incompatible", "incomplete"].includes(report.status)) return null;
  return [
    `eve-bench: exiting 1 because the run is ${report.status}`,
    ...(report.issues ?? []).map((issue) => `  - ${issue}`),
  ].join("\n");
}

/** How to pull this run's artifact locally; only meaningful inside GitHub Actions. */
export function investigateHint(env) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: id } = env;
  if (
    !server ||
    !repository ||
    !id ||
    !/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
    !/^\d+$/u.test(id)
  )
    return null;
  const url = `${server.replace(/\/+$/u, "")}/${repository}/actions/runs/${id}`;
  return { url, command: `eve-bench trials logs ${url}` };
}

function trialStatusLabel(trial) {
  if (!Number.isFinite(trial.reward)) return "incomplete";
  if (trial.agent?.status === "failed") return "agent failed";
  return "reward 0";
}

/**
 * Extracts each sandbox trial archive under `<root>/<harness>/<task>/<attempt>` in-process with
 * bounded expansion and strict member checks. Returns the diagnostics outcome for the trial:
 * rejections are recorded on the measurement, never thrown at the run.
 */
export function trialArchiveSink(root) {
  return async (trial, archive) => {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(trial.task) ||
      !harnesses.has(trial.harness) ||
      !Number.isInteger(trial.attempt) ||
      trial.attempt < 1
    ) {
      return { archived: false, note: "trial archive rejected: unsafe trial identity" };
    }
    const destination = join(root, trial.harness, trial.task, String(trial.attempt));
    try {
      const { skipped } = await extractTrialArchive(archive, { task: trial.task, destination });
      return skipped
        ? { archived: true, note: `skipped ${skipped} link or special member(s)` }
        : { archived: true };
    } catch (error) {
      if (error instanceof ArchiveRejectedError)
        return { archived: false, note: `trial archive rejected: ${error.message}` };
      throw error;
    }
  };
}

/** Output older than this is called out: a sandbox that is neither logging nor changing phase looks stalled. */
const QUIET_AFTER_MS = 2 * 60 * 1000;

function quietSince(trial, now) {
  const since = trial.lastOutputAt ?? trial.phaseStartedAt;
  return since && now - Date.parse(since) >= QUIET_AFTER_MS ? since : null;
}

export function formatAge(since, now) {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

const plain = {
  bold: (t) => t,
  dim: (t) => t,
  green: (t) => t,
  red: (t) => t,
  blue: (t) => t,
  yellow: (t) => t,
};
const ansi = {
  bold: (t) => `\u001b[1m${t}\u001b[22m`,
  dim: (t) => `\u001b[2m${t}\u001b[22m`,
  green: (t) => `\u001b[32m${t}\u001b[39m`,
  red: (t) => `\u001b[31m${t}\u001b[39m`,
  blue: (t) => `\u001b[34m${t}\u001b[39m`,
  yellow: (t) => `\u001b[33m${t}\u001b[39m`,
};
// Redraws run every 16 ms; the spinner advances by wall clock so it does not blur.
const SPINNER_FRAME_MS = 128;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const tokens = (n) =>
  n === undefined
    ? "—"
    : n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(1)}M`
      : n >= 1000
        ? `${Math.round(n / 1000)}K`
        : String(n);

/** Header printed once when the job starts: run, agents under comparison, dataset, trials, runtime. */
export function renderHeader(status, config, style = plain) {
  const harnessList = config.harnesses ?? [];
  const tasks = status.total / config.attempts / Math.max(1, harnessList.length);
  const agents = harnessList.map((harness) =>
    EVE_FAMILY.has(harness) && config.agentRef
      ? `${harness}@${config.agentRef.slice(0, 7)}`
      : harness,
  );
  const stored = [];
  for (const harness of config.baselines ?? []) stored.push(`${harness}@baseline (store)`);
  for (const reference of config.references ?? [])
    if (!harnessList.includes(reference)) stored.push(`${reference} (store)`);
  agents.push(...stored);
  const live = tasks * config.attempts * harnessList.length;
  const runs = live + tasks * config.attempts * stored.length;
  const where =
    config.execution === "local"
      ? "local docker"
      : `vercel-sandbox/${style.bold(config.team ?? "unknown team")}`;
  const runtime = [
    where,
    `${config.vcpus ?? "?"} vcpus`,
    `pool ${config.concurrency}${harnessList.length > 1 ? " per harness" : ""}`,
  ];
  if (status.template)
    runtime.push(
      `snapshot ${style.bold(status.template.snapshotId)}${status.template.reused ? " (reused)" : ""}`,
    );
  return [
    `eve-bench: run ${style.bold(`#${config.job}`)} began`,
    `agents: ${agents.map((agent, index) => (index < harnessList.length ? style.bold(agent) : agent)).join(", ")} · ${config.model}`,
    `dataset: ${config.cohort ? `cohort:${config.cohort}` : config.dataset}${config.task ? ` (${config.task})` : ""}`,
    `trials: ${style.bold(String(config.attempts))} trial${config.attempts === 1 ? "" : "s"} per task · ${style.bold(String(tasks))} tasks · ${style.bold(String(runs))} trial runs${stored.length ? ` (${live} new, ${runs - live} from the store)` : ""}`,
    `runtime: ${runtime.join(" · ")}`,
  ].join("\n");
}

export function summarize(status, style = plain) {
  const state =
    status.state === "completed"
      ? style.green(status.state)
      : ["failed", "cancelled", "timed_out"].includes(status.state)
        ? style.red(status.state)
        : style.blue(status.state);
  const failed = status.failed ?? 0;
  return `status: ${state}${failed ? ` · ${style.red(`${failed} failed`)}` : ""}`;
}

/**
 * One result line: mark, name, outcome, tokens, duration, and the error. The live frame shortens
 * the error to keep its rows on screen; append-only logs keep all of it, since it is the only cause shown.
 */
function finishedRow(trial, name, now, style, maxError = 80) {
  const ok = trial.reward !== null && trial.agentStatus !== "failed";
  const mark = ok ? style.green("✓") : style.red("✗");
  const outcome =
    trial.reward === null
      ? style.red("incomplete")
      : trial.reward >= 1
        ? style.green("resolved")
        : style.yellow(`reward ${trial.reward}`);
  const usage =
    trial.inputTokens === undefined
      ? ""
      : `  ${tokens(trial.inputTokens)}↑ ${tokens(trial.outputTokens)}↓`;
  const note = trial.error
    ? `  ${style.dim(trial.error.length > maxError ? `${trial.error.slice(0, maxError - 1)}…` : trial.error)}`
    : "";
  return `${mark} ${ok ? style.green(name) : style.red(name)}  ${outcome}${usage}  ${style.dim(`in ${formatAge(new Date(now - trial.durationMs).toISOString(), now)}`)}${note}`;
}

/**
 * One row per trial. Finished rows keep their result; active rows show phase, age, and only
 * the last output line. Template provisioning shows as a single phase line.
 */
export function renderProgress(status, now = Date.now(), style = plain, tick = 0, pool) {
  const lines = [];
  if (isProvisioning(status.state)) {
    const age = status.phaseStartedAt ? ` ${style.dim(formatAge(status.phaseStartedAt, now))}` : "";
    lines.push(
      `${style.blue(SPINNER[tick % SPINNER.length])} template ${status.phase ?? status.state}${age}`,
    );
  }
  const finished = status.finished ?? [];
  const active = status.trials ?? [];
  const width = Math.max(
    0,
    ...[...finished, ...active].map((trial) => trialName(trial, status.multiHarness).length),
  );
  const name = (trial) => trialName(trial, status.multiHarness).padEnd(width);
  if (finished.length)
    lines.push("", `completed ${style.bold(`${finished.length}/${status.total}`)}:`);
  for (const trial of finished) lines.push(finishedRow(trial, name(trial), now, style));
  if (active.length)
    lines.push("", `running ${style.bold(`${active.length}/${pool ?? active.length}`)}:`);
  for (const trial of active) {
    const age = trial.phaseStartedAt ? style.dim(formatAge(trial.phaseStartedAt, now)) : "";
    const since = quietSince(trial, now);
    const quiet = since ? `  ${style.yellow(`⚠ no output for ${formatAge(since, now)}`)}` : "";
    lines.push(
      `${style.blue(SPINNER[tick % SPINNER.length])} ${name(trial)}  ${trial.phase} ${age}${quiet}`,
    );
    if (trial.line) lines.push(`  ${style.dim(trial.line)}`);
  }
  return lines;
}

/**
 * log-update clips a frame to the terminal height before wrapping it to the width, so one
 * wrapped line pushes the top of the frame off screen where it can no longer be erased.
 * Cut every line to the width instead; ANSI escapes take no columns and are kept.
 */
export function truncateToWidth(line, columns) {
  if (!columns || columns < 2) return line;
  const limit = columns - 1;
  let out = "";
  let width = 0;
  // oxlint-disable-next-line no-control-regex
  for (const [token, escape] of line.matchAll(/(\u001b\[[0-9;?]*[A-Za-z])|[\s\S]/gu)) {
    if (!escape && width++ === limit) {
      // Replace the last visible character with an ellipsis and close any open style.
      // oxlint-disable-next-line no-control-regex
      return `${out.replace(/[^\u001b]((?:\u001b\[[0-9;?]*[A-Za-z])*)$/u, "…$1")}\u001b[0m`;
    }
    out += token;
  }
  return line;
}

/**
 * log-update can only erase lines still on screen, so a frame taller than the terminal is
 * appended instead of redrawn. Shed detail in order: older completed rows, then command
 * lines under running rows, then running rows themselves.
 */
export function fitToRows(lines, rows) {
  const limit = Math.max(4, (rows ?? Infinity) - 1);
  if (lines.length <= limit) return lines;
  const startsWith = (line, prefix) =>
    // oxlint-disable-next-line no-control-regex
    line.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/gu, "").startsWith(prefix);
  const completedAt = lines.findIndex((line) => startsWith(line, "completed "));
  const runningAt = lines.findIndex((line) => startsWith(line, "running "));
  const head = lines.slice(
    0,
    completedAt !== -1 ? completedAt : runningAt !== -1 ? runningAt : lines.length,
  );
  let completed =
    completedAt === -1 ? [] : lines.slice(completedAt, runningAt === -1 ? lines.length : runningAt);
  let running = runningAt === -1 ? [] : lines.slice(runningAt);
  const over = () => head.length + completed.length + running.length - limit;
  const trimCompleted = (floor) => {
    if (over() <= 0 || completed.length <= 2) return;
    const rows = completed.slice(1).filter((line) => line !== "");
    const keep = Math.max(floor, rows.length - over() - 1);
    if (keep >= rows.length) return;
    completed = [
      completed[0],
      `  … ${rows.length - keep} earlier completed hidden`,
      ...rows.slice(rows.length - keep),
      "",
    ];
  };
  trimCompleted(3);
  if (over() > 0) running = running.filter((line) => !line.startsWith("  "));
  trimCompleted(0);
  if (over() > 0 && running.length > 2) {
    const keep = Math.max(0, running.length - 2 - over());
    running = [...running.slice(0, 1 + keep), `  … ${running.length - 1 - keep} more running`];
  }
  return [...head, ...completed, ...running];
}

function isProvisioning(state) {
  return state === "queued" || state === "provisioning";
}

function createRunHeader(options, write, style, clear) {
  let printed = false;
  return (status) => {
    if (printed || !options.config || (!status.template && isProvisioning(status.state))) return;
    clear?.();
    write(`${renderHeader(status, options.config, style)}\n\n`);
    printed = true;
  };
}

/**
 * Non-TTY output (CI logs, pipes, files) is append-only: redrawing a frame there reprints
 * every row on every change. After the header, each line is one event: a phase change, a
 * result, a stall warning, or a status heartbeat every `heartbeatMs`.
 */
export function createLogRenderer(options = {}) {
  const write = options.write ?? ((text) => (options.stream ?? process.stderr).write(text));
  const clock = () => options.now?.() ?? Date.now();
  const heartbeatMs = options.heartbeatMs ?? 60_000;
  const startedAt = clock();
  const phases = new Map(),
    stalled = new Map(),
    reported = new Set();
  const printHeader = createRunHeader(options, write);
  let templatePhase = null,
    lastHeartbeat = startedAt,
    finalState = null;
  const key = (trial) => `${trial.harness ?? ""}/${trial.task}#${trial.attempt}`;
  return {
    update(status) {
      const now = clock();
      if (!status.template && isProvisioning(status.state)) {
        const phase = status.phase ?? status.state;
        if (phase !== templatePhase) write(`eve-bench: template ${phase}\n`);
        templatePhase = phase;
        return;
      }
      printHeader(status);
      for (const trial of status.finished ?? []) {
        if (reported.has(key(trial))) continue;
        reported.add(key(trial));
        write(
          `${finishedRow(trial, trialName(trial, status.multiHarness), now, plain, Infinity)}\n`,
        );
      }
      for (const trial of status.trials ?? []) {
        const name = trialName(trial, status.multiHarness);
        if (phases.get(key(trial)) !== trial.phase) write(`  ${name}  ${trial.phase}\n`);
        phases.set(key(trial), trial.phase);
        const since = quietSince(trial, now);
        if (since && stalled.get(key(trial)) !== since) {
          write(`⚠ ${name}  no output for ${formatAge(since, now)} (${trial.phase})\n`);
          stalled.set(key(trial), since);
        }
      }
      const terminal = !isProvisioning(status.state) && status.state !== "running";
      if (terminal ? finalState !== status.state : now - lastHeartbeat >= heartbeatMs) {
        write(`${statusLine(status, now - startedAt)}\n`);
        lastHeartbeat = now;
        if (terminal) finalState = status.state;
      }
    },
    done() {},
  };
}

function statusLine(status, elapsedMs) {
  const running = status.trials?.length ?? 0;
  const parts = [`${status.done}/${status.total} done`, `${running} running`];
  parts.push(`${formatAge(new Date(0).toISOString(), elapsedMs)} elapsed`);
  return `${summarize(status, plain)} · ${parts.join(" · ")}`;
}

/**
 * TTY: header once, then one live frame (status line plus rows) owned by log-update, which
 * handles wrapped lines and terminal width. Anything else gets the append-only log renderer.
 */
export function createProgressRenderer(options = {}) {
  const stream = options.stream ?? process.stderr;
  const tty = options.tty ?? Boolean(stream.isTTY);
  if (!tty) return createLogRenderer({ ...options, stream });
  const write = options.write ?? ((text) => stream.write(text));
  const style = ansi;
  const frame = createLogUpdate(stream, { showCursor: true });
  const printHeader = createRunHeader(options, write, style, () => frame.clear());
  let latest = null;
  let timer = null;
  const draw = (status) => {
    printHeader(status);
    const now = options.now?.() ?? Date.now();
    const pool =
      options.config?.concurrency === undefined
        ? undefined
        : options.config.concurrency * (status.harnesses?.length ?? 1);
    const lines = [
      summarize(status, style),
      ...renderProgress(status, now, style, Math.floor(now / SPINNER_FRAME_MS), pool),
    ];
    frame(
      fitToRows(
        lines.map((line) => truncateToWidth(line, stream.columns)),
        stream.rows,
      ).join("\n"),
    );
  };
  return {
    update(status) {
      latest = status;
      draw(status);
      // Polling is slow (seconds); on a TTY keep the spinner and ages moving between polls.
      if (!timer) {
        timer = setInterval(() => {
          if (latest) draw(latest);
        }, options.frameMs ?? 16);
        timer.unref?.();
      }
    },
    done() {
      if (timer) clearInterval(timer);
      timer = null;
      frame.done();
    },
  };
}

export function parseArgs(argv) {
  const input = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index],
      value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined)
      throw new Error(`invalid argument: ${flag ?? ""}`);
    input[flag.slice(2).replaceAll(/-([a-z])/gu, (_, letter) => letter.toUpperCase())] = value;
  }
  return input;
}

export function sandboxBackendOptions(config, actionRoot, env = process.env) {
  return {
    sourceUrl: "https://github.com/vercel/eve.git",
    sourceRevision: config.runnerRevision,
    runnerArchive: { checkout: actionRoot, requireHead: true },
    ...(config.agentRepository
      ? {
          agentSource: {
            repository: config.agentRepository,
            url: `https://github.com/${config.agentRepository}.git`,
            revision: config.agentRef,
            path: config.agentPath,
            token: env.EVE_BENCH_CALLER_SOURCE_TOKEN,
          },
        }
      : {}),
    runProvenance: githubRunProvenance(env),
    vcpus: config.vcpus,
    // Share one active-sandbox pool and task-wave schedule across concurrent harnesses so 4x
    // concurrency does not burst into Sandbox API 429s and peer harnesses time-pair each task.
    scheduleSeed: config.executionId ?? env.GITHUB_RUN_ID ?? config.runnerRevision,
    ...(config.harnesses && config.harnesses.length > 1
      ? {
          maxActiveSandboxes: Math.min(
            config.concurrency * config.harnesses.length,
            Math.max(config.concurrency, 32),
          ),
        }
      : {}),
    // The backend computes the template key and checks it against the tag on the kept template sandbox.
    ...(config.template ? { template: { snapshotId: config.template } } : {}),
    keepTemplate: config.keepTemplate ?? false,
    teamId: env.VERCEL_TEAM_ID,
    projectId: env.VERCEL_PROJECT_ID,
    token: env.VERCEL_TOKEN,
  };
}

export async function run(config, options = {}) {
  const env = options.env ?? process.env;
  const actionRoot = resolve(options.actionRoot ?? moduleRoot);
  const workspace = resolve(options.workspace ?? env.GITHUB_WORKSPACE ?? process.cwd());
  const output = resolve(workspace, config.output);
  const outputRel = relative(workspace, output);
  if (!outputRel || outputRel.startsWith("..") || isAbsolute(outputRel))
    throw new Error("output must be a subdirectory within the caller workspace");
  const capabilities = options.store
    ? createApp(createDefinition(new LocalJobBackend(), options.store))
    : defaultApp;
  await rm(output, { recursive: true, force: true });
  await mkdir(join(output, "jobs"), { recursive: true });
  const selection = await selectTasks({
    ...datasetInput(config),
    ...(config.task ? { task: [config.task] } : {}),
  });
  // Local runs need a unique job name: sandbox names derive from it and collide otherwise.
  const runId = env.GITHUB_RUN_ID ?? `local-${Date.now().toString(36)}`;
  const namespace = config.executionId ? `-${config.executionId}` : "";
  const jobs = config.harnesses.map((harness) => ({
    harness,
    job: `ci-${runId}-${env.GITHUB_RUN_ATTEMPT ?? 1}${namespace}-${harness}`,
  }));
  const backend =
    options.backend ??
    (config.execution === "local"
      ? new LocalJobBackend()
      : new VercelSandboxJobBackend({
          ...sandboxBackendOptions(config, actionRoot, env),
          trialArchiveSink: trialArchiveSink(join(output, "trials")),
        }));
  const cancelAll = () =>
    Promise.allSettled(
      jobs.map((entry) => Promise.resolve().then(() => backend.cancel(entry.job))),
    );
  let interrupted = null;
  const stop = (signal) => {
    interrupted ??= signal;
    void cancelAll();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const runProvenance = () => ({
    ...(config.agentRepository ? { source: agentSource(config) } : {}),
    run: githubRunProvenance(env),
  });
  let modelVersion;
  const persist = async (entry, allowMissing) => {
    const read = () => backend.result(entry.job);
    const result = allowMissing ? ((await attemptRead(read)) ?? placeholder(entry)) : await read();
    if (!allowMissing && !result)
      throw new Error(`${entry.harness}: benchmark completed without a JobResult`);
    const path = join(output, resultPath(entry.harness));
    await mkdir(dirname(path), { recursive: true });
    if (config.execution === "local") await copyLocalArtifacts(entry.job, dirname(path));
    result.provenance = {
      ...result.provenance,
      ...(config.execution === "local"
        ? {
            runner: { repository: "vercel/eve", revision: config.runnerRevision },
            ...runProvenance(),
          }
        : {}),
      ...(modelVersion ? { modelVersion } : {}),
    };
    await writeFile(path, json(result));
    return result;
  };
  const saveReport = async (report) => {
    await writeFile(join(output, "report.json"), json(report));
    await writeFile(join(output, "report.md"), await reportMarkdown(report));
    await writeFile(join(output, "comment.md"), commentMarkdown(report));
  };
  // Stands in for a job that produced no JobResult, so the report still names that harness.
  const placeholder = (entry) => ({
    job: entry.job,
    dataset: { name: selection.lock.name, version: selection.lock.version, commit: "unavailable" },
    harness: entry.harness,
    model: config.model,
    trials: [],
    // Nothing was measured, so there is no mean reward; summarize([]) has this shape.
    summary: { tasks: 0, attempts: 0, resolved: 0, gaps: 0, meanReward: null },
    provenance: runProvenance(),
  });
  const writeManifest = (manifest) => writeFile(join(output, "manifest.json"), json(manifest));
  const readReport = async (store, failures, error) => {
    const results = [];
    for (const entry of jobs) {
      const result = await persist(entry, !failures || failures.has(entry.harness));
      results.push(result);
      const template = result.provenance?.execution?.template;
      if (failures && template?.kept && !template.reused)
        console.error(
          `eve-bench: kept template ${template.snapshotId} (sandbox ${template.sandbox ?? "unknown"}, stopped; delete both when done) for ${entry.harness}`,
        );
    }
    const measured = failures ? results.filter((result) => !failures.has(result.harness)) : [];
    const reported = measured.length ? measured : results;
    if (failures) {
      const dataset = reported[0].dataset;
      if (dataset?.name !== selection.lock.name || dataset?.version !== selection.lock.version)
        store = await resolveStore(config, dataset, capabilities, env, modelVersion);
    }
    const manifest = { ...buildManifest(config, reported, store), tasks: selection.tasks };
    if (failures) await writeManifest(manifest);
    const assessments = [];
    for (const result of results) {
      const entry =
        failures && !failures.has(result.harness) ? store.baselines[result.harness] : null;
      const baseline = entry
        ? await compareBaseline(
            capabilities,
            output,
            result,
            entry,
            store.baselinePools[result.harness] ?? [],
          )
        : [];
      assessments.push(assessHarness(manifest, result, ...baseline));
    }
    const report = buildReport(manifest, assessments);
    if (!failures) {
      report.status = "incomplete";
      report.store.status = resultStoreToken(env) ? "skipped" : "unavailable";
      const message = error instanceof Error ? error.message : String(error);
      report.issues.push(message);
      console.error(`eve-bench: ${message}`);
      await writeManifest(manifest);
    } else {
      report.store = { ...store, published: {} };
      report.issues.push(...failures.values());
      if (measured.length > 1 || (measured.length && manifest.references)) {
        const compared = await compareResults(manifest, measured, output, capabilities);
        report.comparison = compared;
        if (!compared.compatible && report.status !== "incomplete") report.status = "incompatible";
        else if (
          report.status === "comparable" &&
          !compared.comparison &&
          !assessments.some((assessment) => assessment.status === "comparable")
        )
          report.status = "measured";
        report.issues.push(...compared.issues, ...compared.notes);
      }
      report.issues.push(...store.issues.filter((issue) => !report.issues.includes(issue)));
    }
    return { report, results, assessments };
  };
  try {
    // Resolved before any trial so every result, baseline, and reference names the same catalog release.
    if (config.model !== "none")
      modelVersion = await (options.modelVersion ?? resolveModelVersion)(config.model);
    const agentDir = localAgent(config, workspace);
    if (agentDir) {
      const { stdout } = await execFileAsync("git", ["-C", agentDir, "rev-parse", "HEAD"]);
      if (stdout.trim() !== config.agentRef)
        throw new Error("local agent checkout must match agent-ref");
      if (config.prepare)
        await prepareAgent(config.prepare, {
          cwd: workspace,
          env: {
            ...env,
            BENCHMARK_ACTION: actionRoot,
            BENCHMARK_OUTPUT: output,
            AGENT_DIR: agentDir,
          },
        });
    }
    for (const entry of jobs)
      await backend.start(harnessRequest(config, entry.harness, selection, entry.job, workspace));
    // One resolution per run: the header names the same stored results the report compares.
    const store = await resolveStore(config, selection.lock, capabilities, env, modelVersion);
    const agents = headerAgents(store);
    const progress = createProgressRenderer({
      config: {
        ...config,
        job: jobs[0].job,
        team: env.VERCEL_TEAM_SLUG ?? env.VERCEL_TEAM_ID,
        ...agents,
      },
      ...options.progress,
    });
    // A job that ends without completing (template, preparation, or its first trial failed) leaves
    // only its harness unmeasured: the other jobs run on. Only an interrupt or an error thrown here
    // (a global failure) cancels every job.
    const failures = new Map();
    try {
      for (;;) {
        if (interrupted)
          throw new Error(
            `Benchmark run interrupted by ${interrupted}; every harness job was cancelled`,
          );
        const statuses = await Promise.all(jobs.map((entry) => backend.status(entry.job)));
        if (interrupted) continue;
        const status = mergeStatuses(jobs, statuses);
        progress.update(status);
        for (const failure of status.failures) {
          if (failures.has(failure.harness)) continue;
          failures.set(failure.harness, failure.message);
          if (!status.settled)
            console.error(`eve-bench: ${failure.message} (the other harnesses keep running)`);
        }
        if (status.settled) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, options.pollMs ?? 1000));
      }
    } finally {
      // Stop the frame timer on every exit so failures print below a settled frame.
      progress.done();
    }
    const { report, results, assessments } = await readReport(store, failures);
    const publishFailure = await publishResults(config, assessments, capabilities, env, report);
    report.diagnostics = await collectDiagnostics(config, results, output);
    // In CI the command pulls the run's artifact; locally it reads this run's output directory.
    // Relative to the workspace: published reports never carry the runner's absolute paths.
    if (report.diagnostics.length) {
      report.investigate = investigateHint(env) ?? {
        command: `eve-bench trials logs ${relative(workspace, output) || "."}`,
      };
      console.error(
        `eve-bench: diagnostics for ${report.diagnostics.length} failed trial(s) under ${relative(workspace, join(output, logRoot(config)))}`,
      );
      console.error(failureDigest(report).join("\n"));
    }
    await saveReport(report);
    if (publishFailure) throw publishFailure;
    return report;
  } catch (error) {
    // The report for an explicitly requested publication failure is already written; surface the failure.
    if (error instanceof PublishError) throw error;
    // A global failure: no job may outlive the run it belongs to.
    await cancelAll();
    const { report } = await readReport(undefined, null, error);
    await saveReport(report);
    return report;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function compareBaseline(capabilities, output, result, entry, olderEntries) {
  try {
    const path = join(output, baselinePath(result.harness));
    const baseDir = dirname(path);
    const newest = await downloadResult(capabilities, entry, baseDir);
    const pooled = [newest];
    for (let index = 1; index < olderEntries.length; index++) {
      const older = await attemptRead(async () => {
        const loaded = await downloadResult(
          capabilities,
          olderEntries[index],
          join(baseDir, `run-${index}`),
        );
        return canPoolResults(newest, loaded) ? loaded : undefined;
      });
      if (older) pooled.push(older);
    }
    const baseline = pooled.length > 1 ? poolJobResults(pooled) : newest;
    if (pooled.length > 1) await writeFile(path, json(baseline));
    const compatibility = checkCompatibility(baseline, result);
    const deltas = compatibility.compatible
      ? await capabilities.jobs.diff({ base: baseline, candidate: result })
      : null;
    return [baseline, deltas, compatibility];
  } catch {
    return [
      null,
      null,
      {
        compatible: false,
        issues: ["The stored baseline result is invalid or could not be read."],
      },
    ];
  }
}

/** Publishes every complete live result when requested; returns an Error only when publication was explicitly required and failed. */
async function publishResults(config, assessments, capabilities, env, report) {
  const explicit = config.publish === "true";
  if (!shouldPublish(config.publish, env.GITHUB_EVENT_NAME)) return null;
  const fail = (message) => {
    report.issues.push(message);
    return explicit ? new PublishError(message) : null;
  };
  if (!resultStoreToken(env))
    return fail(
      `Publishing was ${explicit ? "requested" : "enabled for this event"} but ${RESULT_STORE_TOKEN_ENV} is not configured; no result was published.`,
    );
  if (!config.agentRepository)
    return fail(
      "Publishing requires an eve-family harness: stored results are keyed by the agent repository and revision.",
    );
  const provenance = githubRunProvenance(env);
  if (!provenance || !env.GITHUB_EVENT_NAME)
    return fail("Publishing requires GitHub Actions run metadata; no result was published.");
  const { id, attempt, url } = provenance;
  const request = {
    repository: config.agentRepository,
    source: { revision: config.agentRef, path: config.agentPath },
    run: { id, attempt, url, event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF ?? "" },
    runnerRevision: config.runnerRevision,
    task: config.task || null,
  };
  let failure = null;
  for (const assessment of assessments) {
    if (assessment.status === "incomplete") {
      report.issues.push(
        `The ${assessment.harness} result was not published because its measurement is incomplete.`,
      );
      continue;
    }
    try {
      const published = await capabilities.results.publish({
        result: assessment.result,
        ...request,
      });
      report.store.published[assessment.harness] = {
        pathname: published.pathname,
        publishedAt: published.entry.publishedAt,
      };
    } catch {
      failure ??= fail(`Publishing the ${assessment.harness} result to the result store failed.`);
    }
  }
  return failure;
}

function measurementCoverage(manifest, result) {
  if (!manifest.tasks) return [];
  const expected = manifest.tasks.flatMap((task) =>
    Array.from({ length: manifest.attempts }, (_, index) => `${task}#${index + 1}`),
  );
  const actual = result.trials.map((trial) => `${trial.task}#${trial.attempt}`);
  const issues = expected
    .filter((key) => !actual.includes(key))
    .map((key) => `missing measurement ${key}`);
  for (const key of actual)
    if (!expected.includes(key)) issues.push(`unexpected measurement ${key}`);
  if (new Set(actual).size !== actual.length) issues.push("duplicate task/attempt measurements");
  return issues;
}

async function prepareAgent(command, options) {
  await new Promise((resolveDone, reject) => {
    const child = spawn("bash", ["-euo", "pipefail", "-c", command], {
      ...options,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolveDone() : reject(new Error(`agent preparation exited with ${code}`)),
    );
  });
}

async function copyLocalArtifacts(job, destination) {
  try {
    await cp(jobDir(job), destination, { recursive: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function agentSource(config) {
  return { repository: config.agentRepository, revision: config.agentRef, path: config.agentPath };
}

function githubRunProvenance(env = process.env) {
  const repository = env.GITHUB_REPOSITORY;
  const id = env.GITHUB_RUN_ID;
  if (!repository || !id) return undefined;
  return {
    repository,
    id,
    attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1),
    url: `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${repository}/actions/runs/${id}`,
  };
}
/** `key: baseline <a>, candidate <b>` for each differing setting; a key one side lacks is `unset`. */
function settingsDifference(baseline, candidate) {
  const value = (settings, key) => (Object.hasOwn(settings, key) ? stable(settings[key]) : "unset");
  return [...new Set([...Object.keys(baseline), ...Object.keys(candidate)])]
    .sort()
    .filter((key) => value(baseline, key) !== value(candidate, key))
    .map((key) => `${key}: baseline ${value(baseline, key)}, candidate ${value(candidate, key)}`)
    .join("; ");
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

if (isMain(import.meta.url)) {
  run(validateConfig(parseArgs(process.argv.slice(2))))
    .then((report) => {
      const reason = exitReason(report);
      if (reason) {
        console.error(reason);
        process.exitCode = 1;
      }
    })
    .catch(cliFailure);
}
