import { isMeasured } from "./measurement.ts";
import type { ModelVersion } from "./model-version.ts";

export type StepStatus = "completed" | "timeout" | "failed" | "skipped";

export interface StepResult {
  readonly status: StepStatus;
  readonly exitCode: number | null;
  readonly durationMs: number;
}

/**
 * Agent model-call usage, normalized so harnesses compare directly. Each harness adapter
 * converts its own counters to these meanings.
 */
export interface Usage {
  /** Every prompt token sent, including cache reads and cache writes. */
  readonly inputTokens: number;
  /** Every generated token, including reasoning. */
  readonly outputTokens: number;
  /** Prompt tokens served from cache (reads only); a subset of `inputTokens`. */
  readonly cachedTokens: number;
  /** Reported spend. Absent when the harness reports no real cost; never an assumed zero. */
  readonly costUsd?: number;
}

export interface SessionMetrics {
  readonly toolCallsPerTurn: readonly number[];
}

/**
 * What the harness itself costs per trial, read from the root agent session (not subagents or
 * delegates). Each field is absent when the harness's output does not show it; absent is
 * unavailable, never zero.
 */
export interface OverheadMetrics {
  /** Input tokens of the first model step, cache reads and writes included: the prompt before any task history. */
  readonly firstStepInputTokens?: number;
  /** Completed model responses. */
  readonly modelSteps?: number;
  /** Tool calls the model requested, by tool name. */
  readonly toolCalls?: Readonly<Record<string, number>>;
}

/**
 * What compaction did in one trial, read from the root session's `context.*`, `usage.recorded` and
 * `model.*` events. Absent when the harness reports no session events; a trial with no compaction
 * reports `count: 0`.
 */
export interface CompactionMetrics {
  /** Compactions that completed. */
  readonly count: number;
  /** Compactions that settled `failed`. */
  readonly failed: number;
  /** The input tokens that triggered each completed compaction, in order. */
  readonly triggerTokens: readonly number[];
  /** Milliseconds from `context.started` to `context.settled` of each completed compaction. */
  readonly latencyMs: readonly number[];
  /**
   * Prompt tokens and cache reads over the first 5 completed root model steps after each
   * completed compaction (steps owned by a turn, not by the compaction itself).
   */
  readonly postCompaction: {
    readonly steps: number;
    readonly inputTokens: number;
    readonly cachedTokens: number;
  };
  /** Model retries and failed context changes that report the request exceeded the context window. */
  readonly overflowErrors: number;
  /**
   * Events the metrics reader skipped because a field it needs was missing or invalid. The other
   * counters still cover every valid event; a non-zero value means they may undercount. Absent in
   * results recorded before it existed.
   */
  readonly malformedEvents?: number;
}

/** Model ids the agent's steps actually ran on: the root session and each delegate's child sessions. */
export interface RecordedModels {
  readonly root: readonly string[];
  readonly delegates: Readonly<Record<string, readonly string[]>>;
}

export interface TrialResult {
  readonly task: string;
  readonly attempt: number;
  readonly harness: string;
  readonly model: string;
  readonly reward: number | null;
  readonly feedback?: string;
  /** The harness's setupCommand step, when it has one; a setup that did not complete skips the agent. */
  readonly setup?: StepResult;
  readonly agent: StepResult;
  readonly verifier: StepResult;
  readonly usage?: Usage;
  readonly sessionMetrics?: readonly SessionMetrics[];
  readonly overhead?: OverheadMetrics;
  readonly compaction?: CompactionMetrics;
  readonly models?: RecordedModels;
  /**
   * The harness reported completing a model call (result.json `reachedModel: true`); absent when
   * false or unknown. See `reachedModel` in measurement.ts for how it combines with usage.
   */
  readonly reachedModel?: boolean;
  readonly artifacts?: readonly { readonly destination: string; readonly ok: boolean }[];
  readonly schemaVersion?: string;
  readonly error?: string;
  /** Whether the trial’s logs and traces were pulled out of its sandbox; never affects the measurement. */
  readonly diagnostics?: { readonly archived: boolean; readonly note?: string };
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface PooledRunReference {
  readonly job: string;
  readonly runId?: string;
  readonly runUrl?: string;
  readonly revision?: string;
  readonly attempts: number;
}

export interface SubjectEveProvenance {
  readonly spec: string;
  readonly sha256?: string;
}

export interface JobProvenance {
  readonly runner?: {
    readonly repository: string;
    readonly revision: string;
  };
  readonly source?: {
    readonly repository: string;
    readonly revision: string;
    readonly path: string;
  };
  readonly run?: {
    readonly repository: string;
    readonly id: string;
    readonly attempt: number;
    readonly url: string;
  };
  /** Individual compatible runs pooled into this JobResult (newest first); absent for single runs. */
  readonly pooledRuns?: readonly PooledRunReference[];
  readonly execution: {
    readonly attempts: number;
    readonly concurrency: number;
    readonly nativeBuild: boolean;
    readonly topology?: "sandbox-per-trial";
    readonly snapshot?: boolean;
    readonly vcpus?: number;
    /** Prepared template snapshot used for every trial; informational, never a compatibility control. */
    readonly template?: {
      readonly snapshotId: string;
      readonly key: string;
      readonly reused: boolean;
      readonly kept: boolean;
      /** Stopped template sandbox whose tags record the key; present when kept. */
      readonly sandbox?: string;
    };
  };
  readonly harness: Readonly<Record<string, unknown>>;
  /** The catalog release the model ID pointed to; baselines and peers must match it. */
  readonly modelVersion?: ModelVersion;
  /** Declared harness settings; the only harness-side baseline compatibility control. */
  readonly harnessSettings?: Readonly<Record<string, string | number | boolean | null>>;
  /** Resolved subject `eve` package under test for tasks declaring `environment.subject_eve = true`. */
  readonly subjectEve?: SubjectEveProvenance;
  readonly verifiers: Readonly<Record<string, string>>;
}

export interface JobResult {
  readonly job: string;
  readonly dataset: { readonly name: string; readonly version: string; readonly commit: string };
  readonly harness: string;
  /** The agent under test (see Harness.contender); recorded beside the harness, never in place of it. */
  readonly contender?: string;
  readonly model: string;
  readonly trials: readonly TrialResult[];
  readonly summary: JobSummary;
  readonly provenance?: JobProvenance;
}

export interface JobSummary {
  readonly tasks: number;
  readonly attempts: number;
  /** Measured attempts with a reward of at least 1. */
  readonly resolved: number;
  /** Attempts that are not measurements (see isMeasured); absent in results written before gaps were counted. */
  readonly gaps?: number;
  /** Mean reward over measured attempts, null when none was measured; a gap is never a zero. */
  readonly meanReward: number | null;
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
