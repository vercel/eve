#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { access, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createLogUpdate } from "log-update";
import { promisify } from "node:util";

import { createApp } from "capable-kit";

import { app as defaultApp, createDefinition } from "../src/app.ts";
import { renderDimensionSections } from "../src/core/dimension-tables.ts";
import { COMPACTION_STRATEGIES, REASONING_LEVELS } from "../src/core/harness.ts";
import { HARNESSES } from "../src/core/harness-names.ts";
import { isMeasured } from "../src/core/measurement.ts";
import { contenderModels, describeEve, describeModels } from "../src/core/recorded-models.ts";
import { modelVersionKey, resolveModelVersion } from "../src/core/model-version.ts";
import { renderCompactionTable, summarizeCompaction } from "../src/core/compaction.ts";
import { renderOverheadTable, summarizeOverhead } from "../src/core/overhead.ts";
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
  diagnosticEntries,
  failureSection,
  escape,
  EVE_FAMILY,
  investigateCommand,
  link,
  modelLabel,
  renderComparedInputs,
  trialName,
} from "./comment.mjs";
import { ArchiveRejectedError, extractTrialArchive } from "./trial-archive.mjs";

export { commentMarkdown, diagnosticEntries, EVE_FAMILY, HARNESSES, trialName };

/**
 * @typedef {import("../src/core/harness.ts").ReasoningLevel} ReasoningLevel
 * @typedef {import("../src/core/harness.ts").CompactionOptions} CompactionOptions
 * @typedef {import("../src/core/harness-names.ts").HarnessName} HarnessName
 * @typedef {import("../src/core/model-version.ts").ModelVersion} ModelVersion
 * @typedef {import("../src/core/result.ts").JobResult} JobResult
 * @typedef {import("../src/core/result.ts").TrialResult} TrialResult
 * @typedef {import("../src/core/result-store.ts").ResultStore} ResultStore
 * @typedef {import("../src/core/result-store.ts").StoredEntry} StoredResultEntry
 * @typedef {import("../src/execution/backend.ts").JobBackend} JobBackend
 * @typedef {import("../src/execution/backend.ts").StartJobRequest} StartJobRequest
 * @typedef {import("../src/jobs-registry.ts").ActiveTrialStatus} ActiveTrialStatus
 * @typedef {import("../src/jobs-registry.ts").FinishedTrialStatus} FinishedTrialStatus
 * @typedef {import("../src/jobs-registry.ts").JobState} JobState
 * @typedef {import("../src/jobs-registry.ts").JobStatus} JobStatus
 * @typedef {import("../src/options.ts").TaskSelection} TaskSelection
 * @typedef {import("./comment.mjs").BenchmarkReport} BenchmarkReport
 * @typedef {import("./comment.mjs").DiagnosticEntry} DiagnosticEntry
 * @typedef {import("./comment.mjs").StoreReferenceStatus} StoreReferenceStatus
 *
 * @typedef {{
 *   readonly harness?: string;
 *   readonly eve?: string;
 *   readonly agentRepository?: string;
 *   readonly agentRef?: string;
 *   readonly agentPaths?: string | readonly string[];
 *   readonly model?: string;
 *   readonly dataset?: string;
 *   readonly cohort?: string;
 *   readonly task?: string;
 *   readonly attempts?: number | string;
 *   readonly concurrency?: number | string;
 *   readonly vcpus?: number | string;
 *   readonly nativeBuild?: boolean | string;
 *   readonly reasoning?: string;
 *   readonly compaction?: string;
 *   readonly contextWindow?: string;
 *   readonly compactionThreshold?: string;
 *   readonly execution?: string;
 *   readonly executionId?: string;
 *   readonly prepare?: string;
 *   readonly publish?: string;
 *   readonly template?: string;
 *   readonly keepTemplate?: boolean | string;
 *   readonly contenders?: string;
 *   readonly output?: string;
 *   readonly runnerRevision?: string;
 *   readonly [key: string]: unknown;
 * }} RawActionConfig
 *
 * @typedef {{
 *   readonly harness: string;
 *   readonly harnesses: HarnessName[];
 *   readonly eve: string;
 *   readonly agentRepository?: string;
 *   readonly agentRef?: string;
 *   readonly agentPaths: string[];
 *   readonly agentPath: string | undefined;
 *   readonly model: string;
 *   readonly dataset?: string;
 *   readonly cohort?: string;
 *   readonly task?: string;
 *   readonly attempts: number;
 *   readonly concurrency: number;
 *   readonly vcpus: number;
 *   readonly nativeBuild: boolean;
 *   readonly reasoning: ReasoningLevel;
 *   readonly compaction: CompactionOptions | undefined;
 *   readonly execution: "local" | "vercel-sandbox";
 *   readonly executionId: string | undefined;
 *   readonly prepare?: string;
 *   readonly publish: "auto" | "true" | "false";
 *   readonly template: string | undefined;
 *   readonly keepTemplate: boolean;
 *   readonly contenders: string[];
 *   readonly output: string;
 *   readonly runnerRevision: string;
 * }} ActionConfig
 *
 * @typedef {{
 *   status: string;
 *   baselines: Record<string, StoredResultEntry | null | undefined>;
 *   baselinePools: Record<string, StoredResultEntry[]>;
 *   references: StoredResultEntry[];
 *   issues: string[];
 *   published: Record<string, { readonly pathname: string; readonly publishedAt: string }>;
 * }} StoreState
 *
 * @typedef {{
 *   readonly task: string;
 *   readonly base: number | null;
 *   readonly candidate: number | null;
 *   readonly delta: number | null;
 * }} TaskDelta
 *
 * @typedef {{
 *   readonly compatible: boolean;
 *   readonly issues: string[];
 * }} CompatibilityCheck
 *
 * @typedef {{
 *   readonly harness: string;
 *   readonly result: JobResult;
 *   readonly baseline: JobResult | null;
 *   readonly deltas: readonly TaskDelta[] | null;
 *   readonly compatibility: CompatibilityCheck | null;
 *   readonly status: "incomplete" | "incompatible" | "comparable" | "measured";
 *   readonly issues: string[];
 * }} HarnessAssessment
 *
 * @typedef {{
 *   readonly harness: string;
 *   readonly entry: StoredResultEntry;
 *   readonly result: string;
 * }} ManifestStoreRef
 *
 * @typedef {{
 *   readonly schemaVersion: string;
 *   readonly mode: string;
 *   readonly harnesses: readonly string[];
 *   readonly results: Record<string, string>;
 *   readonly references?: readonly ManifestStoreRef[];
 *   readonly executionTopology: string;
 *   readonly runnerRevision: string;
 *   readonly source: { readonly repository: string; readonly revision: string; readonly path: string } | null;
 *   readonly dataset: JobResult["dataset"] | null;
 *   readonly task: string | null;
 *   readonly cohort: string | null;
 *   readonly attempts: number;
 *   readonly concurrency: number;
 *   readonly vcpus?: number;
 *   readonly nativeBuild: boolean;
 *   readonly model: string;
 *   readonly modelVersion: ModelVersion | null;
 *   readonly contenders: readonly string[];
 *   readonly template: { readonly snapshotId: string; readonly reused: boolean; readonly kept?: boolean; readonly sandbox?: string } | null;
 *   readonly baselines: Record<string, ManifestStoreRef>;
 *   readonly store: { readonly status: string; readonly issues: readonly string[] };
 *   readonly tasks?: readonly string[];
 * }} RunManifest
 *
 * @typedef {{
 *   readonly references: readonly StoreReferenceStatus[];
 *   readonly comparison: {
 *     readonly compatible: boolean;
 *     readonly complete?: boolean;
 *     readonly results: readonly JobResult[];
 *     readonly issues: readonly string[];
 *   } | null;
 *   readonly compatible: boolean;
 *   readonly issues: readonly string[];
 *   readonly notes: readonly string[];
 * }} ComparisonOutcome
 *
 * @typedef {{
 *   schemaVersion: string;
 *   mode: string;
 *   status: string;
 *   manifest: RunManifest;
 *   harnesses: string[];
 *   results: Record<string, JobResult>;
 *   assessments: Record<string, {
 *     readonly status: string;
 *     readonly baseline: JobResult | null;
 *     readonly deltas: readonly TaskDelta[] | null;
 *     readonly compatibility: CompatibilityCheck | null;
 *   }>;
 *   overhead: Record<string, ReturnType<typeof summarizeOverhead>>;
 *   compaction: Record<string, ReturnType<typeof summarizeCompaction>>;
 *   issues: string[];
 *   store: StoreState;
 *   comparison?: ComparisonOutcome;
 *   diagnostics?: DiagnosticEntry[];
 *   investigate?: { readonly command: string; readonly url?: string | null };
 * }} ActionReport
 *
 * @typedef {{
 *   readonly bold: (text: string) => string;
 *   readonly dim: (text: string) => string;
 *   readonly green: (text: string) => string;
 *   readonly red: (text: string) => string;
 *   readonly blue: (text: string) => string;
 *   readonly yellow: (text: string) => string;
 * }} TextStyle
 *
 * @typedef {{
 *   job: string;
 *   state: JobState;
 *   done: number;
 *   total: number;
 *   failed: number;
 *   running: string[];
 *   trials: ActiveTrialStatus[];
 *   finished: FinishedTrialStatus[];
 *   harnesses?: readonly string[];
 *   multiHarness?: boolean;
 *   template?: { readonly snapshotId: string; readonly reused: boolean };
 *   phase?: string;
 *   phaseStartedAt?: string;
 * }} ProgressStatus
 *
 * @typedef {{
 *   readonly harnesses?: readonly string[];
 *   readonly attempts: number;
 *   readonly concurrency: number;
 *   readonly vcpus?: number;
 *   readonly execution?: string;
 *   readonly model: string;
 *   readonly dataset?: string;
 *   readonly cohort?: string;
 *   readonly task?: string;
 *   readonly agentRef?: string;
 *   readonly job: string;
 *   readonly team?: string;
 *   readonly baselines?: readonly string[];
 *   readonly references?: readonly string[];
 * }} HeaderConfig
 *
 * @typedef {{
 *   readonly write?: (text: string) => void;
 *   readonly stream?: NodeJS.WriteStream;
 *   readonly tty?: boolean;
 *   readonly now?: () => number;
 *   readonly heartbeatMs?: number;
 *   readonly frameMs?: number;
 *   readonly config?: HeaderConfig;
 * }} ProgressRendererOptions
 *
 * @typedef {{
 *   readonly env?: NodeJS.ProcessEnv;
 *   readonly actionRoot?: string;
 *   readonly workspace?: string;
 *   readonly store?: ResultStore;
 *   readonly backend?: JobBackend;
 *   readonly modelVersion?: (model: string) => Promise<ModelVersion>;
 *   readonly progress?: ProgressRendererOptions;
 *   readonly pollMs?: number;
 * }} RunOptions
 */

const DEFAULT_SANDBOX_VCPUS = 4;
const execFileAsync = promisify(execFile);
const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** @param {unknown} value */
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
// Every name a trial, result, or contender can carry: base harnesses and `<harness>.cpuprof`.
/** @type {ReadonlySet<string>} */
const harnesses = new Set(HARNESSES);
/** Harnesses that run an agent checkout; the others are self-contained CLIs and need no agent source. */
const publishModes = new Set(["auto", "true", "false"]);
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
  "compaction",
  "contextWindow",
  "compactionThreshold",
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

/**
 * @param {RawActionConfig} input
 * @returns {ActionConfig}
 */
export function validateConfig(input) {
  for (const key of Object.keys(input))
    if (!KNOWN_INPUTS.has(key))
      throw new Error(
        `unknown option --${key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`,
      );
  const required = /** @type {const} */ (["harness", "model", "output", "runnerRevision"]);
  for (const key of required)
    if (typeof input[key] !== "string" || input[key].length === 0)
      throw new Error(`${key} is required`);
  const harness = /** @type {string} */ (input.harness);
  const model = /** @type {string} */ (input.model);
  const output = /** @type {string} */ (input.output);
  const runnerRevision = /** @type {string} */ (input.runnerRevision);
  if (!input.dataset && !input.cohort) throw new Error("dataset or cohort is required");
  const harnessList = parseHarnesses(harness);
  const needsAgent = usesAgentSource(harnessList);
  const executionRaw = input.execution ?? "vercel-sandbox";
  if (executionRaw !== "local" && executionRaw !== "vercel-sandbox")
    throw new Error("execution must be local or vercel-sandbox");
  /** @type {"local" | "vercel-sandbox"} */
  const execution = executionRaw;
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
  const hasRepository =
    typeof input.agentRepository === "string" && input.agentRepository.length > 0;
  const hasRef = typeof input.agentRef === "string" && input.agentRef.length > 0;
  if (needsAgent) {
    for (const key of /** @type {const} */ (["agentRef", "agentRepository"]))
      if (typeof input[key] !== "string" || input[key].length === 0)
        throw new Error(
          `${key} is required for ${harnessList.filter((name) => EVE_FAMILY.has(name)).join(", ")}`,
        );
    if (!agentPaths.length)
      throw new Error(
        `agentPaths is required for ${harnessList.filter((name) => EVE_FAMILY.has(name)).join(", ")}`,
      );
  } else {
    if (input.agentPaths) throw new Error("agentPaths only applies to the eve harness");
    if (hasRepository !== hasRef)
      throw new Error("agent-repository and agent-ref must be provided together");
  }
  if (hasRepository && !/^[\w.-]+\/[\w.-]+$/u.test(/** @type {string} */ (input.agentRepository)))
    throw new Error("agent-repository must be owner/repository");
  if (hasRef && !/^[0-9a-f]{40}$/u.test(/** @type {string} */ (input.agentRef)))
    throw new Error("agent-ref must be an immutable 40-character commit SHA");
  if (!/^[0-9a-f]{40}$/u.test(runnerRevision))
    throw new Error("runner-revision must be an immutable 40-character commit SHA");
  if (isAbsolute(output) || output.split(/[\\/]/u).includes(".."))
    throw new Error("output must be a relative path within the caller workspace");
  const attempts = Number(input.attempts ?? 1);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10)
    throw new Error("attempts must be an integer from 1 to 10");
  const concurrency = Number(input.concurrency ?? 4);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16)
    throw new Error("concurrency must be an integer from 1 to 16");
  const vcpus = Number(input.vcpus ?? DEFAULT_SANDBOX_VCPUS);
  if (!Number.isInteger(vcpus) || vcpus < 1 || vcpus > 8)
    throw new Error("vcpus must be an integer from 1 to 8");
  const nativeBuild = input.nativeBuild === true || input.nativeBuild === "true";
  if (![true, false, "true", "false", undefined].includes(input.nativeBuild))
    throw new Error("native-build must be true or false");
  const reasoningRaw = input.reasoning || "high";
  /** @type {readonly string[]} */
  const reasoningLevels = REASONING_LEVELS;
  if (!reasoningLevels.includes(reasoningRaw))
    throw new Error(`reasoning must be one of ${REASONING_LEVELS.join(", ")}`);
  const reasoning = /** @type {ReasoningLevel} */ (reasoningRaw);
  const compaction = compactionConfig(input, needsAgent);
  const publishRaw =
    input.publish === undefined || input.publish === "" ? "auto" : String(input.publish);
  if (!publishModes.has(publishRaw)) throw new Error("publish must be auto, true, or false");
  const publish = /** @type {"auto" | "true" | "false"} */ (publishRaw);
  const executionId = input.executionId || undefined;
  if (executionId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(executionId))
    throw new Error("execution-id must use 1-64 letters, digits, dots, underscores, or hyphens");
  const template = input.template || undefined;
  if (template !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/u.test(template))
    throw new Error("template must be a Vercel Sandbox snapshot ID");
  if (![true, false, "true", "false", "", undefined].includes(input.keepTemplate))
    throw new Error("keep-template must be true or false");
  const keepTemplate = input.keepTemplate === true || input.keepTemplate === "true";
  if ((template || keepTemplate) && execution !== "vercel-sandbox")
    throw new Error("template and keep-template require vercel-sandbox execution");
  if (template && harnessList.length > 1)
    throw new Error(
      "template can only be reused for a single harness: snapshots are keyed by harness",
    );
  const contenders = parseContenders(input.contenders ?? "");
  return {
    harness,
    model,
    output,
    runnerRevision,
    ...(input.dataset ? { dataset: input.dataset } : {}),
    ...(input.cohort ? { cohort: input.cohort } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.prepare ? { prepare: input.prepare } : {}),
    harnesses: harnessList,
    agentPaths,
    agentPath: agentPaths[0],
    execution,
    executionId,
    attempts,
    concurrency,
    vcpus,
    nativeBuild,
    reasoning,
    compaction,
    publish,
    template,
    keepTemplate,
    contenders,
    eve: input.eve || "installed",
    ...(hasRepository
      ? {
          agentRef: /** @type {string} */ (input.agentRef),
          agentRepository: /** @type {string} */ (input.agentRepository),
        }
      : {}),
  };
}

/**
 * The eve harness's compaction option from the action inputs, or undefined when none is set.
 * @param {RawActionConfig} input
 * @param {boolean} needsAgent
 * @returns {CompactionOptions | undefined}
 */
function compactionConfig(input, needsAgent) {
  const { compaction: strategy, contextWindow, compactionThreshold } = input;
  if (!strategy) {
    if (contextWindow || compactionThreshold)
      throw new Error("context-window and compaction-threshold require compaction");
    return undefined;
  }
  /** @type {readonly string[]} */
  const strategies = COMPACTION_STRATEGIES;
  if (!strategies.includes(strategy))
    throw new Error(`compaction must be one of ${COMPACTION_STRATEGIES.join(", ")}`);
  if (!needsAgent) throw new Error("compaction only applies to eve");
  /** @type {{ -readonly [K in keyof CompactionOptions]: CompactionOptions[K] }} */
  const compaction = { strategy: /** @type {CompactionOptions["strategy"]} */ (strategy) };
  if (contextWindow) {
    if (!/^[1-9]\d*$/u.test(contextWindow))
      throw new Error("context-window must be a positive integer");
    compaction.contextWindowTokens = Number(contextWindow);
  }
  if (compactionThreshold) {
    const threshold = Number(compactionThreshold);
    if (!(threshold > 0 && threshold <= 1))
      throw new Error("compaction-threshold must be greater than 0 and at most 1");
    compaction.threshold = threshold;
  }
  return compaction;
}

/**
 * Contenders named by the caller for the comment's ranking tables: `<harness>@head` (the live run
 * at agent-ref), `<harness>@baseline` (its stored baseline), `<harness>@store` (a store reference),
 * or a bare `<harness>` (its live run). Distinct, order preserved; empty means every column.
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseContenders(value) {
  if (typeof value !== "string" || value.length > 400)
    throw new Error("contenders must be a comma-separated list");
  const forms = "<harness>, <harness>@head, <harness>@baseline, or <harness>@store";
  const tokens = value
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  for (const token of tokens) {
    const [harness, suffix, ...extra] = token.split("@");
    if (
      extra.length ||
      !harness ||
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

/**
 * @param {unknown} pathsValue
 * @returns {string[]}
 */
function parseAgentPaths(pathsValue) {
  /** @type {unknown} */
  let paths;
  if (pathsValue === undefined || pathsValue === "") return [];
  if (typeof pathsValue === "string") {
    const trimmed = pathsValue.trim();
    if (trimmed.startsWith("[")) {
      try {
        paths = JSON.parse(trimmed);
      } catch {
        throw new Error("agent-paths must be a JSON array");
      }
    } else {
      paths = [trimmed];
    }
  } else {
    paths = pathsValue;
  }
  if (!Array.isArray(paths) || paths.length > 1)
    throw new Error("agent-paths must contain a single agent directory");
  /** @type {string[]} */
  const validated = [];
  for (const [index, path] of paths.entries()) {
    if (
      typeof path !== "string" ||
      !path ||
      isAbsolute(path) ||
      path.split(/[\\/]/u).includes("..")
    ) {
      throw new Error(`agent-paths[${index}] must be a path within the source repository`);
    }
    validated.push(path);
  }
  return validated;
}

/**
 * Harness list from a comma-separated string: known names, distinct, order preserved.
 * @param {unknown} value
 * @returns {HarnessName[]}
 */
export function parseHarnesses(value) {
  if (typeof value !== "string" || value.length > 200)
    throw new Error("harness must be a comma-separated list of harness names");
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.length) throw new Error(`harness is required (one of ${HARNESSES.join(", ")})`);
  for (const name of names) {
    if (!harnesses.has(name))
      throw new Error(`unknown harness: ${name} (expected one of ${HARNESSES.join(", ")})`);
  }
  if (new Set(names).size !== names.length) throw new Error("harness names must be distinct");
  return /** @type {HarnessName[]} */ (names);
}

/** @param {readonly string[]} harnessList */
export function usesAgentSource(harnessList) {
  return harnessList.some((name) => EVE_FAMILY.has(name));
}

const FAILED_STATES = ["failed", "cancelled", "timed_out", "incomplete"];

/**
 * One status for the renderer across every harness job: counts summed, trials tagged with their
 * harness. Each job that ended without completing is listed in `failures`, naming its harness;
 * the other jobs keep running. `settled` is true once every job is terminal. The merged state is
 * `completed` only when every job completed, and `failed` when every job is terminal but some failed.
 * @param {readonly { readonly harness: string; readonly job: string }[]} jobs
 * @param {readonly (Partial<JobStatus> | undefined)[]} statuses
 */
export function mergeStatuses(jobs, statuses) {
  /**
   * @template {{ readonly harness?: string }} T
   * @param {readonly T[] | undefined} list
   * @param {string} harness
   */
  const tagged = (list, harness) => (list ?? []).map((trial) => ({ ...trial, harness }));
  /** @type {ProgressStatus} */
  const merged = {
    job: jobs[0]?.job ?? "",
    state: "running",
    done: 0,
    total: 0,
    failed: 0,
    running: [],
    trials: [],
    finished: [],
    harnesses: jobs.map((entry) => entry.harness),
  };
  /** @type {{ harness: string; message: string }[]} */
  const failures = [];
  /** @type {Partial<JobStatus> | null} */
  let provisioning = null;
  for (const [index, entry] of jobs.entries()) {
    const status = statuses[index];
    if (!status) {
      failures.push({
        harness: entry.harness,
        message: `${entry.harness}: Benchmark job disappeared: ${entry.job}`,
      });
      continue;
    }
    merged.done += status.done ?? 0;
    merged.total += status.total ?? 0;
    merged.failed += status.failed ?? 0;
    merged.running.push(
      ...(status.running ?? []).map((name) =>
        jobs.length > 1 ? `${entry.harness}/${name}` : name,
      ),
    );
    merged.trials.push(...tagged(status.trials, entry.harness));
    merged.finished.push(...tagged(status.finished, entry.harness));
    if (index === 0 && status.template) merged.template = status.template;
    if (status.state && ["queued", "provisioning"].includes(status.state) && !provisioning)
      provisioning = status;
    if (status.state && FAILED_STATES.includes(status.state)) {
      failures.push({
        harness: entry.harness,
        message: `${entry.harness}: ${status.error ?? `Benchmark job ${status.state}`}`,
      });
    }
  }
  const states = statuses.map((status) => status?.state);
  const settled = states.every(
    (state) => state === "completed" || state === undefined || FAILED_STATES.includes(state),
  );
  if (states.every((state) => state === "completed")) merged.state = "completed";
  else if (settled) merged.state = "failed";
  else if (provisioning && !states.includes("running")) {
    merged.state = "provisioning";
    if (provisioning.phase) merged.phase = provisioning.phase;
    if (provisioning.phaseStartedAt) merged.phaseStartedAt = provisioning.phaseStartedAt;
  }
  return { ...merged, multiHarness: jobs.length > 1, settled, failures };
}

/**
 * Whether this run publishes its results: explicit `true`/`false`, or `auto` for trusted events only.
 * @param {string} publish
 * @param {string | undefined} eventName
 */
export function shouldPublish(publish, eventName) {
  if (publish === "true") return true;
  if (publish === "false") return false;
  return ELIGIBLE_PUBLISH_EVENTS.has(eventName ?? "");
}

/**
 * Start request for one harness. Only eve-family harnesses read the agent checkout; the rest ignore it.
 * @param {ActionConfig} config
 * @param {string} harness
 * @param {TaskSelection} selection
 * @param {string} job
 * @param {string} [workspace]
 * @returns {StartJobRequest}
 */
export function harnessRequest(config, harness, selection, job, workspace = process.cwd()) {
  const agent =
    config.agentPath && config.execution === "local"
      ? resolve(workspace, config.agentPath)
      : undefined;
  return {
    job,
    harness,
    model: config.model,
    eve: config.eve,
    ...(agent ? { agent } : {}),
    ...(config.cohort
      ? { cohort: config.cohort }
      : config.dataset
        ? { dataset: config.dataset }
        : {}),
    ...(config.task ? { tasks: [config.task] } : {}),
    attempts: config.attempts,
    concurrency: config.concurrency,
    nativeBuild: config.nativeBuild,
    reasoning: config.reasoning,
    ...(config.compaction ? { compaction: config.compaction } : {}),
    selection,
  };
}

/** @param {string} harness */
export function resultPath(harness) {
  return `jobs/${harness}/result.json`;
}

/** @param {string} harness */
export function referencePath(harness) {
  return `jobs/references/${harness}/result.json`;
}

/** @param {string} harness */
export function baselinePath(harness) {
  return `jobs/baselines/${harness}/result.json`;
}

/**
 * Manifest for a run of one or more harnesses. `results` lists every live harness; store
 * baselines and references are recorded per harness. `harness` names the first harness for
 * consumers that expect one identity.
 * @param {Pick<ActionConfig, "agentRepository" | "agentRef" | "agentPath">} config
 */
function sourceMetadata(config) {
  if (!config.agentRepository || !config.agentRef) return null;
  return {
    repository: config.agentRepository,
    revision: config.agentRef,
    path: config.agentPath ?? ".",
  };
}

/**
 * @param {ActionConfig} config
 * @param {readonly JobResult[]} results
 * @param {StoreState} [store]
 * @returns {RunManifest}
 */
export function buildManifest(config, results, store = emptyStore()) {
  /** @type {readonly string[]} */
  const harnessList = config.harnesses ?? (results[0]?.harness ? [results[0].harness] : []);
  const first = results.find((result) => result?.harness === harnessList[0]) ?? results[0];
  const references = store.references
    .filter((entry) => !harnessList.includes(entry.harness))
    .map((entry) => ({ harness: entry.harness, entry, result: referencePath(entry.harness) }));
  /** @type {Record<string, ManifestStoreRef>} */
  const baselines = Object.fromEntries(
    Object.entries(store.baselines ?? {})
      .filter(
        /** @returns {pair is [string, StoredResultEntry]} */
        (pair) => Boolean(pair[1]),
      )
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
    source: sourceMetadata(config),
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

/**
 * @param {string} [status]
 * @param {string[]} [issues]
 * @returns {StoreState}
 */
function emptyStore(status = "unavailable", issues = []) {
  return { status, baselines: {}, baselinePools: {}, references: [], issues, published: {} };
}

/**
 * @param {JobResult | null | undefined} baseline
 * @param {JobResult} candidate
 * @returns {CompatibilityCheck}
 */
export function checkCompatibility(baseline, candidate) {
  if (!baseline || typeof baseline !== "object" || !Array.isArray(baseline.trials)) {
    return { compatible: false, issues: ["baseline is not a valid JobResult"] };
  }
  /** @type {string[]} */
  const issues = [];
  for (const key of /** @type {const} */ (["name", "version", "commit"]))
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
    if (pooledBaseline) {
      const candidateAttempts = cp.execution?.attempts;
      if (!bp.pooledRuns?.every((run) => run.attempts === candidateAttempts))
        issues.push("execution attempts differs");
    } else if (bp.execution?.attempts !== cp.execution?.attempts) {
      issues.push("execution attempts differs");
    }
    for (const key of /** @type {const} */ (["nativeBuild", "topology", "snapshot", "vcpus"]))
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
    if (EVE_FAMILY.has(candidate.harness) && bp.source?.path !== cp.source?.path)
      issues.push("agent source path differs");
    if (!cp.source?.revision) issues.push("candidate source revision is missing");
  }
  const candidateExpected = cp?.execution?.attempts ?? candidate.summary?.attempts ?? 0;
  const baselineExpected = pooledBaseline
    ? (bp?.execution?.attempts ?? baseline.summary?.attempts ?? 0)
    : candidateExpected;
  /** @type {readonly [string, JobResult, number][]} */
  const sides = [
    ["baseline", baseline, baselineExpected],
    ["candidate", candidate, candidateExpected],
  ];
  for (const [label, result, expectedAttempts] of sides) {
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

/**
 * Trials that are not measurements (see isMeasured); a timeout or zero score is still measured.
 * @param {JobResult} result
 */
export function incompleteTrials(result) {
  return (result.trials ?? []).filter((trial) => !isMeasured(trial));
}

/**
 * One harness assessed against its stored baseline (when any): status, deltas, and issues.
 * `measured` means a complete, valid measurement without a comparable baseline. A stored
 * baseline that does not match (or cannot be read) is a note: it never changes the live verdict.
 * @param {RunManifest} manifest
 * @param {JobResult} result
 * @param {JobResult | null} [baseline]
 * @param {readonly TaskDelta[] | null} [deltas]
 * @param {CompatibilityCheck | null} [compatibility]
 * @returns {HarnessAssessment}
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

/**
 * Combined report over every live harness, keyed by harness name in the given order.
 * @param {RunManifest} manifest
 * @param {HarnessAssessment | readonly HarnessAssessment[]} assessments
 * @returns {ActionReport}
 */
export function buildReport(manifest, assessments) {
  const list = Array.isArray(assessments) ? assessments : [assessments];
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
    results: Object.fromEntries(list.map((assessment) => [assessment.harness, assessment.result])),
    assessments: Object.fromEntries(
      list.map((assessment) => [
        assessment.harness,
        {
          status: assessment.status,
          baseline: assessment.baseline,
          deltas: assessment.deltas,
          compatibility: assessment.compatibility,
        },
      ]),
    ),
    // Per-trial values stay on each trial in `results`; this is their per-harness summary.
    overhead: Object.fromEntries(
      list.map((assessment) => [
        assessment.harness,
        summarizeOverhead(assessment.result.trials ?? []),
      ]),
    ),
    compaction: Object.fromEntries(
      list.map((assessment) => [
        assessment.harness,
        summarizeCompaction(assessment.result.trials ?? []),
      ]),
    ),
    issues: list.flatMap((assessment) => assessment.issues),
    store: emptyStore(manifest.store?.status ?? "unavailable", [...(manifest.store?.issues ?? [])]),
  };
}

/**
 * Compares the live results through jobs.compare, then adds each stored reference that matches
 * their controls. Only live-vs-live incompatibility makes the comparison incompatible; a stored
 * reference that cannot be read or does not match is dropped with a note naming why.
 * @param {RunManifest} manifest
 * @param {readonly JobResult[]} results
 * @param {string} output
 * @param {typeof defaultApp} capabilities
 * @returns {Promise<ComparisonOutcome>}
 */
async function compareResults(manifest, results, output, capabilities) {
  /** @param {readonly JobResult[]} jobs */
  const compare = async (jobs) =>
    /** @type {NonNullable<ComparisonOutcome["comparison"]>} */ (
      JSON.parse(await capabilities.jobs.compare({ jobs: [...jobs], format: "json" }))
    );
  /** @type {Map<ManifestStoreRef, StoreReferenceStatus>} */
  const outcomes = new Map();
  /** @type {{ reference: ManifestStoreRef; saved: JobResult }[]} */
  const loaded = [];
  /** @type {string[]} */
  const notes = [];
  /**
   * @param {ManifestStoreRef} reference
   * @param {string} status
   * @param {string} reason
   * @param {string} [job]
   */
  const drop = (reference, status, reason, job) => {
    outcomes.set(reference, { ...reference, status, reason, ...(job ? { job } : {}) });
    notes.push(`Reference ${reference.harness} not compared: ${reason}`);
  };
  for (const reference of manifest.references ?? []) {
    try {
      const { result: saved } = await capabilities.results.download({
        pathname: reference.entry.resultPathname,
        directory: join(output, dirname(reference.result)),
      });
      loaded.push({ reference, saved });
    } catch {
      drop(reference, "invalid", "stored result is invalid or could not be read.");
    }
  }
  const live = results.length > 1 ? await compare(results) : null;
  const liveIssues = live?.issues ?? [];
  /** @type {{ reference: ManifestStoreRef; saved: JobResult }[]} */
  let kept = [];
  if (live && !live.compatible) {
    for (const { reference, saved } of loaded)
      drop(reference, "not compared", "the live harnesses are incompatible.", saved.job);
  } else {
    for (const { reference, saved } of loaded) {
      const check = await compare([...results, saved]);
      if (check.compatible) kept.push({ reference, saved });
      else
        drop(
          reference,
          "incompatible",
          `${check.issues.filter((issue) => !liveIssues.includes(issue)).join(" ") || "controls differ."}`,
          saved.job,
        );
    }
  }
  let comparison = kept.length
    ? await compare([...results, ...kept.map(({ saved }) => saved)])
    : live;
  if (kept.length && comparison && !comparison.compatible) {
    // Each reference matched the live controls alone; together they conflict, so none is compared.
    for (const { reference, saved } of kept)
      drop(reference, "incompatible", "it conflicts with another stored reference.", saved.job);
    kept = [];
    comparison = live;
  }
  for (const { reference, saved } of kept)
    outcomes.set(reference, { ...reference, status: "loaded", job: saved.job });
  const references = (manifest.references ?? []).flatMap((reference) => {
    const outcome = outcomes.get(reference);
    return outcome ? [outcome] : [];
  });
  return {
    references,
    comparison,
    compatible: comparison?.compatible ?? true,
    issues: comparison?.issues ?? [],
    notes,
  };
}

/**
 * Same-harness baselines for every live harness plus store references for harnesses not run live.
 * @param {ActionConfig} config
 * @param {{ readonly name: string; readonly version: string }} dataset
 * @param {typeof defaultApp} capabilities
 * @param {NodeJS.ProcessEnv} env
 * @param {ModelVersion | undefined} modelVersion
 * @returns {Promise<StoreState>}
 */
async function resolveStore(config, dataset, capabilities, env, modelVersion) {
  if (!resultStoreToken(env)) return emptyStore("unavailable", [STORE_UNAVAILABLE_ISSUE]);
  if (!config.agentRepository)
    return emptyStore("unavailable", [
      "The result store is keyed by repository; runs without agent-repository and agent-ref are not compared with stored results.",
    ]);
  /** @type {StoreState} */
  const store = {
    status: "resolved",
    baselines: {},
    baselinePools: {},
    references: [],
    issues: [],
    published: {},
  };
  /** @type {Map<string, StoredResultEntry>} */
  const seen = new Map();
  try {
    for (const harness of config.harnesses) {
      const resolution = await capabilities.results.resolve({
        repository: config.agentRepository,
        dataset: { name: dataset.name, version: dataset.version },
        model: config.model,
        harness,
        candidateRevision: config.agentRef ?? "",
        ...(modelVersion ? { modelVersion } : {}),
        ...(config.compaction ? { compaction: config.compaction } : {}),
      });
      store.baselines[harness] = resolution.baseline;
      store.baselinePools[harness] = [
        ...(resolution.baselinePool ?? (resolution.baseline ? [resolution.baseline] : [])),
      ];
      store.issues.push(...resolution.issues.filter((issue) => !store.issues.includes(issue)));
      for (const entry of resolution.references) {
        if (config.harnesses.includes(/** @type {HarnessName} */ (entry.harness))) continue;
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

/**
 * Which stored agents this run will be compared with; empty when the store is unavailable.
 * @param {StoreState} store
 */
function headerAgents(store) {
  return {
    baselines: Object.entries(store.baselines)
      .filter(([, entry]) => entry)
      .map(([harness]) => harness),
    references: store.references.map((entry) => entry.harness),
  };
}

/** @param {{ readonly reused?: boolean; readonly kept?: boolean }} template */
export function templateDisposition(template) {
  return template.reused ? "reused" : template.kept ? "created, kept" : "created, deleted";
}

/**
 * @param {string} label
 * @param {StoredResultEntry} entry
 */
function storeEntryLine(label, entry) {
  return `- ${label}: ${escape(entry.source.revision)} (${link("run", entry.run.url)}), published ${escape(entry.publishedAt)}`;
}

/** @param {ActionReport} report */
export async function reportMarkdown(report) {
  const harnessList = report.harnesses;
  const firstHarness = harnessList[0];
  const first = firstHarness ? report.results[firstHarness] : undefined;
  const dataset = first?.dataset;
  const lines = [
    "# eve benchmark",
    "",
    `Status: **${escape(report.status)}**`,
    "",
    `${harnessList.length > 1 ? "Harnesses" : "Harness"}: ${harnessList.map(escape).join(", ")}`,
    "",
    `Model: ${escape(modelLabel(report, first))}`,
    "",
    ...harnessList.flatMap((harness) => {
      const result = report.results[harness];
      const models = result && contenderModels(result);
      const eve = result?.provenance?.harnessSettings?.eve;
      return [
        ...(result?.contender
          ? [
              `Contender${harnessList.length > 1 ? ` (${escape(harness)})` : ""}: ${escape(result.contender)}`,
              "",
            ]
          : []),
        ...(models
          ? [
              `Recorded models${harnessList.length > 1 ? ` (${escape(harness)})` : ""}: ${escape(describeModels(models))}`,
              "",
            ]
          : []),
        ...(eve !== undefined && result
          ? [
              `Installed eve${harnessList.length > 1 ? ` (${escape(harness)})` : ""}: ${escape(describeEve(result))}`,
              "",
            ]
          : []),
      ];
    }),
    `Dataset: ${escape(`${dataset?.name ?? "—"}@${dataset?.version ?? "—"}`)}`,
    "",
    `Runner: ${escape(first?.provenance?.runner?.revision ?? report.manifest.runnerRevision ?? "unknown")}`,
    "",
    ...(report.manifest.template
      ? [
          `Template: ${escape(report.manifest.template.snapshotId)} (${templateDisposition(report.manifest.template)})`,
          "",
        ]
      : []),
  ];
  const source = report.manifest.source;
  if (source)
    lines.push(
      `Source: ${escape(source.revision)} (${link("run", first?.provenance?.run?.url ?? "")})`,
      "",
    );
  const failure = failureSection(report);
  if (failure) return `${[...lines, ...failure, ""].join("\n")}\n`;
  for (const harness of harnessList) {
    const assessment = report.assessments?.[harness] ?? {
      status: report.status,
      baseline: null,
      deltas: null,
      compatibility: null,
    };
    const result = report.results[harness];
    if (!result) continue;
    // Each harness's own run stays one click away; the dimension sections below carry the verdict.
    lines.push(
      `<details><summary><b>${escape(harness)}</b> · ${escape(assessment.status)}</summary>`,
      "",
    );
    if (assessment.baseline) {
      lines.push(
        `Baseline: ${escape(assessment.baseline.provenance?.source?.revision ?? "unknown")} (${link("baseline run", assessment.baseline.provenance?.run?.url ?? "")})${assessment.compatibility?.compatible ? "" : ", not compared: its controls differ"}`,
        "",
      );
    }
    lines.push(
      renderTaskTable(
        result,
        "markdown",
        assessment.status === "comparable" && assessment.deltas ? assessment.deltas : undefined,
      ),
      "",
      "</details>",
      "",
    );
  }
  const results = harnessList.flatMap((harness) => {
    const result = report.results?.[harness] ?? first;
    return result ? [result] : [];
  });
  const performanceInput = results.length > 1 ? results : results[0];
  if (performanceInput) lines.push(renderPerformanceDetails(performanceInput));
  const feedback = results.flatMap((result) =>
    result.trials
      .filter((trial) => trial.feedback)
      .map((trial) => ({ ...trial, harness: result.harness })),
  );
  if (feedback.length)
    lines.push(
      "",
      ...feedback.map(
        (trial) =>
          `- ${escape(trialName(trial, harnessList.length > 1))}: ${escape(trial.feedback)}`,
      ),
    );
  const store = report.store;
  lines.push("", "## Result store", "");
  if (store.status !== "resolved") {
    lines.push(
      `- Store: ${store.status === "failed" ? "unavailable (query failed)" : store.status === "skipped" ? "not consulted because the run did not complete" : "not configured"}; no stored baselines or references.`,
    );
  } else {
    for (const harness of harnessList) {
      const entry = store.baselines?.[harness];
      lines.push(
        entry
          ? storeEntryLine(`Baseline (${harness})`, entry)
          : `- Baseline (${escape(harness)}): none yet`,
      );
    }
    if (store.references.length)
      for (const entry of store.references)
        lines.push(storeEntryLine(`Reference ${entry.harness}`, entry));
    else lines.push("- References: none yet");
  }
  const published = Object.entries(store.published ?? {});
  lines.push(
    published.length
      ? `- Published: ${published.map(([harness, entry]) => `${escape(harness)} → ${escape(entry.pathname)}`).join(", ")}`
      : "- Published: no",
  );
  // Dimension sections rank this run's columns and compare each with its own baseline; the PR comment shares them.
  const columns = comparisonColumns(report);
  const compared = report.comparison;
  if (comparable(report, columns)) {
    lines.push("", renderDimensionSections(columns));
    const overhead = renderOverheadTable(columns);
    if (overhead) lines.push("", "## Overhead", "", overhead);
    const compaction = renderCompactionTable(columns);
    if (compaction) lines.push("", "## Compaction", "", compaction);
  }
  if (compared) lines.push("", ...renderComparedInputs(report));
  const diagnostics = diagnosticEntries(report.diagnostics ?? [], columns);
  if (diagnostics.length) {
    lines.push("", "## Diagnostics", "");
    diagnostics.forEach((entry, index) => {
      lines.push(
        `${index + 1}. ${escape(trialName(entry, harnessList.length > 1))} (${escape(entry.status)})`,
        "",
      );
      for (const detail of [
        entry.error && `Error: ${entry.error}`,
        entry.note,
        !entry.files?.length && entry.directory && "No logs captured.",
      ].filter(Boolean)) {
        lines.push(`   ${escape(detail)}`, "");
      }
      lines.push("   ```sh", `   ${investigateCommand(report, entry)}`, "   ```", "");
    });
  }
  if (report.issues.length) lines.push("", ...report.issues.map((issue) => `- ${escape(issue)}`));
  return `${lines.join("\n")}\n`;
}

const DIAGNOSTIC_FILES = [
  "agent.log",
  "worker-stderr.log",
  "agent/events.ndjson",
  "agent/observability.ndjson",
  "verifier.log",
];

/**
 * Trials worth investigating: incomplete, zero reward, or a failed agent.
 * @param {JobResult} result
 */
export function investigableTrials(result) {
  return (result.trials ?? []).filter(
    (trial) =>
      !Number.isFinite(trial.reward) || trial.reward === 0 || trial.agent?.status === "failed",
  );
}

/**
 * @param {Pick<ActionConfig, "execution">} config
 * @param {readonly JobResult[]} results
 * @param {string} output
 * @returns {Promise<DiagnosticEntry[]>}
 */
export async function collectDiagnostics(config, results, output) {
  /** @type {DiagnosticEntry[]} */
  const entries = [];
  for (const result of results)
    for (const trial of investigableTrials(result)) {
      const harness = result.harness;
      // Local execution copies the job directory beside result.json; sandbox archives land under trials/<harness>.
      const directory =
        config.execution === "local"
          ? `jobs/${harness}/${trial.task}/${trial.attempt}`
          : `trials/${harness}/${trial.task}/${trial.attempt}`;
      /** @type {string[]} */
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

/**
 * Each failed trial's full reason and the command that pulls its logs, for append-only output.
 * @param {BenchmarkReport} report
 */
export function failureDigest(report) {
  /** @type {string[]} */
  const lines = [];
  for (const entry of report.diagnostics ?? []) {
    lines.push(
      `✗ ${entry.harness}/${entry.task}#${entry.attempt} (${entry.status})${entry.error ? `: ${entry.error}` : ""}`,
    );
    if (entry.note) lines.push(`    ${entry.note}`);
    if (report.investigate?.command)
      lines.push(
        `    ${report.investigate.command} --harness ${entry.harness} --task ${entry.task}`,
      );
  }
  return lines;
}

/**
 * Why a finished run exits non-zero, so a red CI step always names its cause.
 * @param {BenchmarkReport} report
 */
export function exitReason(report) {
  if (!report.status || !["incompatible", "incomplete"].includes(report.status)) return null;
  return [
    `eve-bench: exiting 1 because the run is ${report.status}`,
    ...(report.issues ?? []).map((issue) => `  - ${issue}`),
  ].join("\n");
}

/**
 * How to pull this run's artifact locally; only meaningful inside GitHub Actions.
 * @param {NodeJS.ProcessEnv} env
 */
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

/** @param {TrialResult} trial */
function trialStatusLabel(trial) {
  if (!Number.isFinite(trial.reward)) return "incomplete";
  if (trial.agent?.status === "failed") return "agent failed";
  return "reward 0";
}

/**
 * Extracts each sandbox trial archive under `<root>/<harness>/<task>/<attempt>` in-process with
 * bounded expansion and strict member checks. Returns the diagnostics outcome for the trial:
 * rejections are recorded on the measurement, never thrown at the run.
 * @param {string} root
 */
export function trialArchiveSink(root) {
  /**
   * @param {{ readonly harness: string; readonly task: string; readonly attempt: number }} trial
   * @param {Uint8Array} archive
   */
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
      await rm(destination, { recursive: true, force: true });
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

/** One line per active sandbox, redrawn in place on a TTY and printed on change otherwise. Always stderr. */
/** Output older than this is called out: a sandbox that is neither logging nor changing phase looks stalled. */
const QUIET_AFTER_MS = 2 * 60 * 1000;

/**
 * @param {string} since
 * @param {number} now
 */
export function formatAge(since, now) {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

/** @type {TextStyle} */
const plain = {
  bold: (t) => t,
  dim: (t) => t,
  green: (t) => t,
  red: (t) => t,
  blue: (t) => t,
  yellow: (t) => t,
};
/** @type {TextStyle} */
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
/** @param {number | undefined} n */
const tokens = (n) =>
  n === undefined
    ? "—"
    : n >= 1_000_000
      ? `${(n / 1_000_000).toFixed(1)}M`
      : n >= 1000
        ? `${Math.round(n / 1000)}K`
        : String(n);

/**
 * Header printed once when the job starts: run, agents under comparison, dataset, trials, runtime.
 * @param {Pick<ProgressStatus, "total" | "template">} status
 * @param {HeaderConfig} config
 * @param {TextStyle} [style]
 */
export function renderHeader(status, config, style = plain) {
  const harnessList = config.harnesses ?? [];
  const tasks = status.total / config.attempts / Math.max(1, harnessList.length);
  const agents = harnessList.map((harness) =>
    EVE_FAMILY.has(harness) && config.agentRef
      ? `${harness}@${config.agentRef.slice(0, 7)}`
      : harness,
  );
  /** @type {string[]} */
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

/**
 * @param {Pick<ProgressStatus, "state" | "failed">} status
 * @param {TextStyle} [style]
 */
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
 * @param {FinishedTrialStatus} trial
 * @param {string} name
 * @param {number} now
 * @param {TextStyle} style
 * @param {number} [maxError]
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
 * @param {Pick<ProgressStatus, "state" | "total" | "phase" | "phaseStartedAt" | "multiHarness"> & { readonly finished?: readonly FinishedTrialStatus[]; readonly trials?: readonly ActiveTrialStatus[] }} status
 * @param {number} [now]
 * @param {TextStyle} [style]
 * @param {number} [tick]
 * @param {number} [pool]
 * @returns {string[]}
 */
export function renderProgress(
  status,
  now = Date.now(),
  style = plain,
  tick = 0,
  pool = undefined,
) {
  /** @type {string[]} */
  const lines = [];
  if (status.state === "provisioning" || status.state === "queued") {
    const age = status.phaseStartedAt ? ` ${style.dim(formatAge(status.phaseStartedAt, now))}` : "";
    lines.push(
      `${style.blue(SPINNER[tick % SPINNER.length] ?? "⠋")} template ${status.phase ?? status.state}${age}`,
    );
  }
  const finished = status.finished ?? [];
  const active = status.trials ?? [];
  const width = Math.max(
    0,
    ...[...finished, ...active].map((trial) => trialName(trial, status.multiHarness).length),
  );
  /** @param {import("./comment.mjs").TrialIdentity} trial */
  const name = (trial) => trialName(trial, status.multiHarness).padEnd(width);
  if (finished.length)
    lines.push("", `completed ${style.bold(`${finished.length}/${status.total}`)}:`);
  for (const trial of finished) lines.push(finishedRow(trial, name(trial), now, style));
  if (active.length)
    lines.push("", `running ${style.bold(`${active.length}/${pool ?? active.length}`)}:`);
  for (const trial of active) {
    const age = trial.phaseStartedAt ? style.dim(formatAge(trial.phaseStartedAt, now)) : "";
    const since = trial.lastOutputAt ?? trial.phaseStartedAt;
    const quiet =
      since && now - Date.parse(since) >= QUIET_AFTER_MS
        ? `  ${style.yellow(`⚠ no output for ${formatAge(since, now)}`)}`
        : "";
    lines.push(
      `${style.blue(SPINNER[tick % SPINNER.length] ?? "⠋")} ${name(trial)}  ${trial.phase} ${age}${quiet}`,
    );
    if (trial.line) lines.push(`  ${style.dim(trial.line)}`);
  }
  return lines;
}

/**
 * log-update clips a frame to the terminal height before wrapping it to the width, so one
 * wrapped line pushes the top of the frame off screen where it can no longer be erased.
 * Cut every line to the width instead; ANSI escapes take no columns and are kept.
 * @param {string} line
 * @param {number | undefined} columns
 */
export function truncateToWidth(line, columns) {
  if (!columns || columns < 2) return line;
  const limit = columns - 1;
  let out = "",
    width = 0,
    index = 0,
    cut = false;
  while (index < line.length) {
    // oxlint-disable-next-line no-control-regex
    const escape = /^\u001b\[[0-9;?]*[A-Za-z]/u.exec(line.slice(index));
    if (escape) {
      out += escape[0];
      index += escape[0].length;
      continue;
    }
    const codePoint = line.codePointAt(index);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    if (width === limit) {
      cut = true;
      break;
    }
    out += char;
    width += 1;
    index += char.length;
  }
  if (!cut) return line;
  // Replace the last visible character with an ellipsis and close any open style.
  // oxlint-disable-next-line no-control-regex
  return `${out.replace(/[^\u001b]((?:\u001b\[[0-9;?]*[A-Za-z])*)$/u, "…$1")}\u001b[0m`;
}

/**
 * log-update can only erase lines still on screen, so a frame taller than the terminal is
 * appended instead of redrawn. Shed detail in order: older completed rows, then command
 * lines under running rows, then running rows themselves.
 * @param {readonly string[]} lines
 * @param {number | undefined} rows
 */
export function fitToRows(lines, rows) {
  const limit = Math.max(4, (rows ?? Infinity) - 1);
  if (lines.length <= limit) return [...lines];
  /**
   * @param {string} line
   * @param {string} prefix
   */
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
  /** @param {number} floor */
  const trimCompleted = (floor) => {
    if (over() <= 0 || completed.length <= 2) return;
    const rows = completed.slice(1).filter((line) => line !== "");
    const keep = Math.max(floor, rows.length - over() - 1);
    if (keep >= rows.length) return;
    completed = [
      completed[0] ?? "",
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

/**
 * Non-TTY output (CI logs, pipes, files) is append-only: redrawing a frame there reprints
 * every row on every change. After the header, each line is one event: a phase change, a
 * result, a stall warning, or a status heartbeat every `heartbeatMs`.
 * @param {ProgressRendererOptions} [options]
 */
export function createLogRenderer(options = {}) {
  const write =
    options.write ??
    ((/** @type {string} */ text) => (options.stream ?? process.stderr).write(text));
  const clock = () => options.now?.() ?? Date.now();
  const heartbeatMs = options.heartbeatMs ?? 60_000;
  const startedAt = clock();
  /** @type {Map<string, string>} */
  const phases = new Map();
  /** @type {Map<string, string>} */
  const stalled = new Map();
  /** @type {Set<string>} */
  const reported = new Set();
  let header = false;
  /** @type {string | null} */
  let templatePhase = null;
  let lastHeartbeat = startedAt;
  /** @type {JobState | null} */
  let finalState = null;
  /** @param {import("./comment.mjs").TrialIdentity} trial */
  const key = (trial) => `${trial.harness ?? ""}/${trial.task}#${trial.attempt}`;
  return {
    /** @param {ProgressStatus} status */
    update(status) {
      const now = clock();
      const settled = status.template || !["queued", "provisioning"].includes(status.state);
      if (!settled) {
        const phase = status.phase ?? status.state;
        if (phase !== templatePhase) write(`eve-bench: template ${phase}\n`);
        templatePhase = phase;
        return;
      }
      if (!header && options.config) {
        write(`${renderHeader(status, options.config, plain)}\n\n`);
        header = true;
      }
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
        const since = trial.lastOutputAt ?? trial.phaseStartedAt;
        if (
          since &&
          now - Date.parse(since) >= QUIET_AFTER_MS &&
          stalled.get(key(trial)) !== since
        ) {
          write(`⚠ ${name}  no output for ${formatAge(since, now)} (${trial.phase})\n`);
          stalled.set(key(trial), since);
        }
      }
      const terminal = !["queued", "provisioning", "running"].includes(status.state);
      if (terminal ? finalState !== status.state : now - lastHeartbeat >= heartbeatMs) {
        write(`${statusLine(status, now - startedAt)}\n`);
        lastHeartbeat = now;
        if (terminal) finalState = status.state;
      }
    },
    done() {},
  };
}

/**
 * @param {ProgressStatus} status
 * @param {number} elapsedMs
 */
function statusLine(status, elapsedMs) {
  const running = status.trials?.length ?? 0;
  const parts = [`${status.done}/${status.total} done`, `${running} running`];
  parts.push(`${formatAge(new Date(0).toISOString(), elapsedMs)} elapsed`);
  return `${summarize(status, plain)} · ${parts.join(" · ")}`;
}

/**
 * TTY: header once, then one live frame (status line plus rows) owned by log-update, which
 * handles wrapped lines and terminal width. Anything else gets the append-only log renderer.
 * @param {ProgressRendererOptions} [options]
 */
export function createProgressRenderer(options = {}) {
  const stream = options.stream ?? process.stderr;
  const tty = options.tty ?? Boolean(stream.isTTY);
  if (!tty) return createLogRenderer({ ...options, stream });
  const write = options.write ?? ((/** @type {string} */ text) => stream.write(text));
  const style = ansi;
  const frame = createLogUpdate(stream, { showCursor: true });
  let header = false;
  /** @type {ProgressStatus | null} */
  let latest = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  /** @param {ProgressStatus} status */
  const draw = (status) => {
    // Print the header once the template is known so the runtime line is complete;
    // until then the frame alone shows the provisioning phase.
    const settled = status.template || !["queued", "provisioning"].includes(status.state);
    if (!header && options.config && settled) {
      frame.clear();
      write(`${renderHeader(status, options.config, style)}\n\n`);
      header = true;
    }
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
    /** @param {ProgressStatus} status */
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

/**
 * @param {readonly string[]} argv
 * @returns {Record<string, string>}
 */
export function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const input = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index],
      value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined)
      throw new Error(`invalid argument: ${flag ?? ""}`);
    input[
      flag
        .slice(2)
        .replaceAll(/-([a-z])/gu, (_, /** @type {string} */ letter) => letter.toUpperCase())
    ] = value;
  }
  return input;
}

/**
 * @param {ActionConfig} config
 * @param {string} actionRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import("../src/execution/vercel-sandbox.ts").VercelSandboxBackendOptions}
 */
export function sandboxBackendOptions(config, actionRoot, env = process.env) {
  const runProvenance = githubRunProvenance(env);
  return {
    sourceUrl: "https://github.com/vercel/eve.git",
    sourceRevision: config.runnerRevision,
    runnerArchive: { checkout: actionRoot, requireHead: true },
    ...(config.agentRepository && config.agentPath && config.agentRef
      ? {
          agentSource: {
            repository: config.agentRepository,
            url: `https://github.com/${config.agentRepository}.git`,
            revision: config.agentRef,
            path: config.agentPath,
            ...(env.EVE_BENCH_CALLER_SOURCE_TOKEN
              ? { token: env.EVE_BENCH_CALLER_SOURCE_TOKEN }
              : {}),
          },
        }
      : {}),
    ...(runProvenance ? { runProvenance } : {}),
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
    ...(env.VERCEL_TEAM_ID ? { teamId: env.VERCEL_TEAM_ID } : {}),
    ...(env.VERCEL_PROJECT_ID ? { projectId: env.VERCEL_PROJECT_ID } : {}),
    ...(env.VERCEL_TOKEN ? { token: env.VERCEL_TOKEN } : {}),
  };
}

/**
 * @param {ActionConfig} config
 * @param {RunOptions} [options]
 * @returns {Promise<ActionReport>}
 */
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
    ...(config.cohort
      ? { cohort: config.cohort }
      : config.dataset
        ? { dataset: config.dataset }
        : {}),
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
  /** @type {NodeJS.Signals | null} */
  let interrupted = null;
  /** @param {NodeJS.Signals} signal */
  const stop = (signal) => {
    interrupted ??= signal;
    void cancelAll();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const source = sourceMetadata(config);
  /**
   * @param {JobResult} result
   * @returns {Partial<NonNullable<JobResult["provenance"]>>}
   */
  const provenance = (result) => {
    const runMeta = githubRunProvenance(env);
    if (config.execution === "local") {
      return {
        ...result.provenance,
        runner: { repository: "vercel/eve", revision: config.runnerRevision },
        ...(source ? { source } : {}),
        ...(runMeta ? { run: runMeta } : {}),
      };
    }
    return source && !result.provenance?.source
      ? { ...result.provenance, source }
      : (result.provenance ?? {});
  };
  /** @type {ModelVersion | undefined} */
  let modelVersion;
  /**
   * @param {{ readonly harness: string; readonly job: string }} entry
   * @param {JobResult} result
   * @returns {Promise<JobResult>}
   */
  const persist = async (entry, result) => {
    const dir = join(output, "jobs", entry.harness);
    await mkdir(dir, { recursive: true });
    if (config.execution === "local") await copyLocalArtifacts(entry.job, dir);
    /** @type {JobResult} */
    const withProvenance = {
      ...result,
      provenance: /** @type {JobResult["provenance"]} */ ({
        ...provenance(result),
        ...(modelVersion ? { modelVersion } : {}),
      }),
    };
    await writeFile(join(dir, "result.json"), json(withProvenance));
    return withProvenance;
  };
  // Stands in for a job that produced no JobResult, so the report still names that harness.
  /**
   * @param {{ readonly harness: string; readonly job: string }} entry
   * @returns {JobResult}
   */
  const placeholder = (entry) => {
    const runMeta = githubRunProvenance(env);
    return {
      job: entry.job,
      dataset: {
        name: selection.lock.name,
        version: selection.lock.version,
        commit: "unavailable",
      },
      harness: entry.harness,
      model: config.model,
      trials: [],
      // Nothing was measured, so there is no mean reward; summarize([]) has this shape.
      summary: { tasks: 0, attempts: 0, resolved: 0, gaps: 0, meanReward: null },
      provenance: /** @type {JobResult["provenance"]} */ ({
        ...(source ? { source } : {}),
        ...(runMeta ? { run: runMeta } : {}),
      }),
    };
  };
  try {
    // Resolved before any trial so every result, baseline, and reference names the same catalog release.
    if (config.model !== "none")
      modelVersion = await (options.modelVersion ?? resolveModelVersion)(config.model);
    if (config.execution === "local" && config.agentPath) {
      const { stdout } = await execFileAsync("git", [
        "-C",
        resolve(workspace, config.agentPath),
        "rev-parse",
        "HEAD",
      ]);
      if (stdout.trim() !== config.agentRef)
        throw new Error("local agent checkout must match agent-ref");
      if (config.prepare)
        await prepareAgent(config.prepare, {
          cwd: workspace,
          env: {
            ...env,
            BENCHMARK_ACTION: actionRoot,
            BENCHMARK_OUTPUT: output,
            AGENT_DIR: resolve(workspace, config.agentPath),
          },
        });
    }
    for (const entry of jobs)
      await backend.start(harnessRequest(config, entry.harness, selection, entry.job, workspace));
    // One resolution per run: the header names the same stored results the report compares.
    let store = await resolveStore(config, selection.lock, capabilities, env, modelVersion);
    const agents = headerAgents(store);
    const team = env.VERCEL_TEAM_SLUG ?? env.VERCEL_TEAM_ID;
    const progress = createProgressRenderer({
      config: {
        ...config,
        job: jobs[0]?.job ?? "",
        ...(team ? { team } : {}),
        ...agents,
      },
      ...options.progress,
    });
    // A job that ends without completing (template, preparation, or its first trial failed) leaves
    // only its harness unmeasured: the other jobs run on. Only an interrupt or an error thrown here
    // (a global failure) cancels every job.
    /** @type {Map<string, string>} */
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
    /** @type {JobResult[]} */
    const results = [];
    for (const entry of jobs) {
      /** @type {JobResult | undefined} */
      let result;
      if (failures.has(entry.harness)) {
        try {
          result = await backend.result(entry.job);
        } catch {}
        result ??= placeholder(entry);
      } else {
        result = await backend.result(entry.job);
        if (!result) throw new Error(`${entry.harness}: benchmark completed without a JobResult`);
      }
      const persisted = await persist(entry, result);
      results.push(persisted);
      const template = persisted.provenance?.execution?.template;
      if (template && !template.reused && template.kept)
        console.error(
          `eve-bench: kept template ${template.snapshotId} (sandbox ${template.sandbox ?? "unknown"}, stopped; delete both when done) for ${entry.harness}`,
        );
    }
    // Failed harnesses carry placeholders: the dataset, manifest, and comparison come from measured jobs only.
    const measured = results.filter((result) => !failures.has(result.harness));
    const dataset = (measured[0] ?? results[0])?.dataset;
    if (
      dataset &&
      (dataset.name !== selection.lock.name || dataset.version !== selection.lock.version)
    )
      store = await resolveStore(config, dataset, capabilities, env, modelVersion);
    /** @type {RunManifest} */
    const manifest = {
      ...buildManifest(config, measured.length ? measured : results, store),
      tasks: selection.tasks,
    };
    await writeFile(join(output, "manifest.json"), json(manifest));
    /** @type {HarnessAssessment[]} */
    const assessments = [];
    for (const result of results) {
      /** @type {JobResult | null} */
      let baseline = null;
      /** @type {readonly TaskDelta[] | null} */
      let deltas = null;
      /** @type {CompatibilityCheck | null} */
      let compatibility = null;
      const entry = failures.has(result.harness) ? null : store.baselines[result.harness];
      const poolEntries = failures.has(result.harness)
        ? []
        : (store.baselinePools?.[result.harness] ?? (entry ? [entry] : []));
      if (entry) {
        try {
          const baseDir = join(output, dirname(baselinePath(result.harness)));
          const { result: newest } = await capabilities.results.download({
            pathname: entry.resultPathname,
            directory: baseDir,
          });
          const pooled = [newest];
          for (let index = 1; index < poolEntries.length; index++) {
            const poolEntry = poolEntries[index];
            if (!poolEntry) continue;
            try {
              const { result: older } = await capabilities.results.download({
                pathname: poolEntry.resultPathname,
                directory: join(baseDir, `run-${index}`),
              });
              if (canPoolResults(newest, older)) pooled.push(older);
            } catch {
              // Keep the newer runs if an older pooled run cannot be read.
            }
          }
          baseline = pooled.length > 1 ? poolJobResults(pooled) : newest;
          if (pooled.length > 1) await writeFile(join(baseDir, "result.json"), json(baseline));
          compatibility = checkCompatibility(baseline, result);
          if (compatibility.compatible)
            deltas = await capabilities.jobs.diff({ base: baseline, candidate: result });
        } catch {
          compatibility = {
            compatible: false,
            issues: ["The stored baseline result is invalid or could not be read."],
          };
          baseline = null;
        }
      }
      assessments.push(assessHarness(manifest, result, baseline, deltas, compatibility));
    }
    const report = buildReport(manifest, assessments);
    report.store = { ...store, published: {} };
    report.issues.push(...failures.values());
    if (measured.length > 1 || (measured.length && manifest.references)) {
      report.comparison = await compareResults(manifest, measured, output, capabilities);
      // Only live harnesses that do not share controls are incompatible; dropped stored inputs are notes.
      if (!report.comparison.compatible && report.status !== "incomplete")
        report.status = "incompatible";
      else if (
        report.status === "comparable" &&
        !report.comparison.comparison &&
        assessments.every((assessment) => assessment.status !== "comparable")
      )
        report.status = "measured";
      report.issues.push(...report.comparison.issues, ...report.comparison.notes);
    }
    report.issues.push(...store.issues.filter((issue) => !report.issues.includes(issue)));
    const publishFailure = await publishResults(config, assessments, capabilities, env, report);
    report.diagnostics = await collectDiagnostics(config, results, output);
    // In CI the command pulls the run's artifact; locally it reads this run's output directory.
    // Relative to the workspace: published reports never carry the runner's absolute paths.
    if (report.diagnostics.length)
      report.investigate = investigateHint(env) ?? {
        command: `eve-bench trials logs ${relative(workspace, output) || "."}`,
      };
    if (report.diagnostics.length) {
      console.error(
        `eve-bench: diagnostics for ${report.diagnostics.length} failed trial(s) under ${relative(workspace, join(output, config.execution === "local" ? "jobs" : "trials"))}`,
      );
      console.error(failureDigest(report).join("\n"));
    }
    await writeFile(join(output, "report.json"), json(report));
    await writeFile(join(output, "report.md"), await reportMarkdown(report));
    await writeFile(join(output, "comment.md"), commentMarkdown(report));
    if (publishFailure) throw publishFailure;
    return report;
  } catch (error) {
    // The report for an explicitly requested publication failure is already written; surface the failure.
    if (error instanceof PublishError) throw error;
    // A global failure: no job may outlive the run it belongs to.
    await cancelAll();
    /** @type {JobResult[]} */
    const results = [];
    for (const entry of jobs) {
      /** @type {JobResult | undefined} */
      let result;
      try {
        result = await backend.result(entry.job);
      } catch {}
      result ??= placeholder(entry);
      results.push(await persist(entry, result));
    }
    /** @type {RunManifest} */
    const manifest = { ...buildManifest(config, results), tasks: selection.tasks };
    const report = buildReport(
      manifest,
      results.map((result) => assessHarness(manifest, result)),
    );
    report.status = "incomplete";
    report.store = emptyStore(resultStoreToken(env) ? "skipped" : "unavailable");
    const message = error instanceof Error ? error.message : String(error);
    report.issues.push(message);
    console.error(`eve-bench: ${message}`);
    await writeFile(join(output, "manifest.json"), json(manifest));
    await writeFile(join(output, "report.json"), json(report));
    await writeFile(join(output, "report.md"), await reportMarkdown(report));
    await writeFile(join(output, "comment.md"), commentMarkdown(report));
    return report;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

/**
 * Publishes every complete live result when requested; returns an Error only when publication was explicitly required and failed.
 * @param {ActionConfig} config
 * @param {readonly HarnessAssessment[]} assessments
 * @param {typeof defaultApp} capabilities
 * @param {NodeJS.ProcessEnv} env
 * @param {ActionReport} report
 * @returns {Promise<PublishError | null>}
 */
async function publishResults(config, assessments, capabilities, env, report) {
  const explicit = config.publish === "true";
  if (!shouldPublish(config.publish, env.GITHUB_EVENT_NAME)) return null;
  /** @param {string} message */
  const fail = (message) => {
    report.issues.push(message);
    return explicit ? new PublishError(message) : null;
  };
  if (!resultStoreToken(env))
    return fail(
      `Publishing was ${explicit ? "requested" : "enabled for this event"} but ${RESULT_STORE_TOKEN_ENV} is not configured; no result was published.`,
    );
  if (!config.agentRepository || !config.agentRef)
    return fail(
      "Publishing requires agent-repository and agent-ref: stored results are keyed by repository and revision.",
    );
  const provenance = githubRunProvenance(env);
  if (!provenance || !env.GITHUB_EVENT_NAME)
    return fail("Publishing requires GitHub Actions run metadata; no result was published.");
  /** @type {PublishError | null} */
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
        repository: config.agentRepository,
        source: { revision: config.agentRef, path: config.agentPath ?? "." },
        run: {
          id: provenance.id,
          attempt: provenance.attempt,
          url: provenance.url,
          event: env.GITHUB_EVENT_NAME,
          ref: env.GITHUB_REF ?? "",
        },
        runnerRevision: config.runnerRevision,
        task: config.task || null,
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

/**
 * @param {RunManifest} manifest
 * @param {JobResult} result
 * @returns {string[]}
 */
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

/**
 * @param {string} command
 * @param {{ readonly cwd: string; readonly env: NodeJS.ProcessEnv }} options
 * @returns {Promise<void>}
 */
async function prepareAgent(command, options) {
  await new Promise((/** @type {(value?: void) => void} */ resolveDone, reject) => {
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

/**
 * @param {string} job
 * @param {string} destination
 */
async function copyLocalArtifacts(job, destination) {
  try {
    await cp(jobDir(job), destination, { recursive: true });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") throw error;
  }
}

/** @param {NodeJS.ProcessEnv} [env] */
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

/**
 * `key: baseline <a>, candidate <b>` for each differing setting; a key one side lacks is `unset`.
 * @param {Readonly<Record<string, unknown>>} baseline
 * @param {Readonly<Record<string, unknown>>} candidate
 */
function settingsDifference(baseline, candidate) {
  /**
   * @param {Readonly<Record<string, unknown>>} settings
   * @param {string} key
   */
  const value = (settings, key) => (Object.hasOwn(settings, key) ? stable(settings[key]) : "unset");
  return [...new Set([...Object.keys(baseline), ...Object.keys(candidate)])]
    .sort()
    .filter((key) => value(baseline, key) !== value(candidate, key))
    .map((key) => `${key}: baseline ${value(baseline, key)}, candidate ${value(candidate, key)}`)
    .join("; ");
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(validateConfig(parseArgs(process.argv.slice(2))))
    .then((report) => {
      const reason = exitReason(report);
      if (reason) {
        console.error(reason);
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
