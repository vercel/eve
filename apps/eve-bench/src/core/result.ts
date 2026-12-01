import { z } from "zod";

import type { DatasetLock } from "./dataset.ts";
import { isMeasured } from "./measurement.ts";
import { compact } from "./object.ts";

export const modelVersionSchema = z.object({
  id: z.string(),
  released: z.string(),
  knowledge: z.string().optional(),
});

const stepResultSchema = z.object({
  status: z.enum(["completed", "timeout", "failed", "skipped"]),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
});

/** Normalized agent model-call usage; each harness adapter converts its own counters to these meanings. */
const usageSchema = z.object({
  /** Every prompt token sent, including cache reads and cache writes. */
  inputTokens: z.number(),
  /** Every generated token, including reasoning. */
  outputTokens: z.number(),
  /** Prompt tokens served from cache (reads only); a subset of `inputTokens`. */
  cachedTokens: z.number(),
  /** Reported spend. Absent when the harness reports no real cost; never an assumed zero. */
  costUsd: z.number().optional(),
});

const sessionMetricsSchema = z.object({
  toolCallsPerTurn: z.array(z.number().int().nonnegative()).max(10_000).readonly(),
});

/**
 * What the harness itself costs per trial, read from the root agent session. Each field is absent
 * when the harness's output does not show it; absent is unavailable, never zero.
 */
const overheadSchema = z.object({
  /** Input tokens of the first model step, cache reads and writes included. */
  firstStepInputTokens: z.number().int().nonnegative().optional(),
  /** Completed model responses. */
  modelSteps: z.number().int().nonnegative().optional(),
  /** Tool calls the model requested, by tool name. */
  toolCalls: z.record(z.string(), z.number().int().nonnegative()).readonly().optional(),
});

/** Model ids the agent's steps actually ran on: the root session and each delegate's child sessions. */
const recordedModelsSchema = z.object({
  root: z.array(z.string()).readonly(),
  delegates: z.record(z.string(), z.array(z.string()).readonly()).readonly(),
});

export const trialResultSchema = z.object({
  task: z.string(),
  attempt: z.number().int().positive(),
  harness: z.string(),
  model: z.string(),
  reward: z.number().nullable(),
  feedback: z.string().optional(),
  /** The harness's setupCommand step, when it has one; a setup that did not complete skips the agent. */
  setup: stepResultSchema.optional(),
  agent: stepResultSchema,
  verifier: stepResultSchema,
  usage: usageSchema.optional(),
  sessionMetrics: z.array(sessionMetricsSchema).max(100).readonly().optional(),
  overhead: overheadSchema.optional(),
  models: recordedModelsSchema.optional(),
  /** The harness reported completing a model call; see `reachedModel` in measurement.ts. */
  reachedModel: z.boolean().optional(),
  artifacts: z
    .array(z.object({ destination: z.string(), ok: z.boolean() }))
    .readonly()
    .optional(),
  schemaVersion: z.string().optional(),
  error: z.string().optional(),
  /** Whether the trial's logs and traces were pulled out of its sandbox; never affects the measurement. */
  diagnostics: z.object({ archived: z.boolean(), note: z.string().optional() }).optional(),
  startedAt: z.string(),
  finishedAt: z.string(),
});

const pooledRunSchema = z.object({
  job: z.string(),
  runId: z.string().optional(),
  runUrl: z.string().optional(),
  revision: z.string().optional(),
  attempts: z.number().int().positive(),
});

const subjectEveSchema = z.object({ spec: z.string(), sha256: z.string().optional() });

const provenanceSchema = z.object({
  runner: z.object({ repository: z.string(), revision: z.string() }).optional(),
  source: z.object({ repository: z.string(), revision: z.string(), path: z.string() }).optional(),
  run: z
    .object({
      repository: z.string(),
      id: z.string(),
      attempt: z.number().int().positive(),
      url: z.string(),
    })
    .optional(),
  /** Individual compatible runs pooled into this JobResult (newest first); absent for single runs. */
  pooledRuns: z.array(pooledRunSchema).readonly().optional(),
  execution: z.object({
    attempts: z.number().int().positive(),
    concurrency: z.number().int().positive(),
    nativeBuild: z.boolean(),
    topology: z.literal("sandbox-per-trial").optional(),
    snapshot: z.boolean().optional(),
    vcpus: z.number().int().positive().optional(),
    /** Prepared template snapshot used for every trial; informational, never a compatibility control. */
    template: z
      .object({
        snapshotId: z.string(),
        key: z.string(),
        reused: z.boolean(),
        kept: z.boolean(),
        sandbox: z.string().optional(),
      })
      .optional(),
  }),
  harness: z.record(z.string(), z.unknown()).readonly(),
  /** The catalog release the model ID pointed to; baselines and peers must match it. */
  modelVersion: modelVersionSchema.optional(),
  /** Declared harness settings; the only harness-side baseline compatibility control. */
  harnessSettings: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .readonly()
    .optional(),
  /** Resolved subject `eve` package for tasks declaring `environment.subject_eve = true`. */
  subjectEve: subjectEveSchema.optional(),
  verifiers: z.record(z.string(), z.string()).readonly(),
});

const summarySchema = z.object({
  tasks: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  /** Measured attempts with a reward of at least 1. */
  resolved: z.number().int().nonnegative(),
  /** Attempts that are not measurements (see isMeasured); absent in results written before gaps were counted. */
  gaps: z.number().int().nonnegative().optional(),
  /** Mean reward over measured attempts, null when none was measured; a gap is never a zero. */
  meanReward: z.number().nullable(),
});

/** A saved job result; the schema every reader validates stored and uploaded results against. */
export const jobResultSchema = z.object({
  job: z.string(),
  dataset: z.object({ name: z.string(), version: z.string(), commit: z.string() }),
  harness: z.string(),
  /** The agent under test (see Harness.contender); recorded beside the harness, never in place of it. */
  contender: z.string().optional(),
  model: z.string(),
  trials: z.array(trialResultSchema).readonly(),
  summary: summarySchema,
  provenance: provenanceSchema.optional(),
});

export type StepResult = z.infer<typeof stepResultSchema>;
export type StepStatus = StepResult["status"];
export type Usage = z.infer<typeof usageSchema>;
export type SessionMetrics = z.infer<typeof sessionMetricsSchema>;
export type OverheadMetrics = z.infer<typeof overheadSchema>;
export type RecordedModels = z.infer<typeof recordedModelsSchema>;
export type TrialResult = z.infer<typeof trialResultSchema>;
export type PooledRunReference = z.infer<typeof pooledRunSchema>;
export type SubjectEveProvenance = z.infer<typeof subjectEveSchema>;
export type JobProvenance = z.infer<typeof provenanceSchema>;
export type JobSummary = z.infer<typeof summarySchema>;
export type JobResult = z.infer<typeof jobResultSchema>;

export function datasetIdentity(lock: DatasetLock): JobResult["dataset"] {
  return {
    name: lock.name,
    version: lock.version,
    commit: lock.sources
      .map((source) => (source.kind === "git" ? source.commit : `path:${source.dir}`))
      .join(","),
  };
}

/** Assembles a job result from its sorted trials; every backend records results this way. */
export function jobResult(
  fields: Omit<JobResult, "summary" | "trials"> & { readonly trials: TrialResult[] },
): JobResult {
  const { contender, provenance, trials, ...identity } = fields;
  trials.sort((a, b) => a.task.localeCompare(b.task) || a.attempt - b.attempt);
  return compact({
    ...identity,
    trials,
    summary: summarize(trials),
    provenance,
    contender: contender || undefined,
  });
}

export function summarize(trials: readonly TrialResult[]): JobSummary {
  const tasks = new Set(trials.map((trial) => trial.task)).size;
  const rewards = trials.filter(isMeasured).map((trial) => trial.reward!);
  const resolved = rewards.filter((reward) => reward >= 1).length;
  const meanReward =
    rewards.length === 0 ? null : rewards.reduce((a, b) => a + b, 0) / rewards.length;
  return {
    tasks,
    attempts: trials.length,
    resolved,
    gaps: trials.length - rewards.length,
    meanReward,
  };
}
