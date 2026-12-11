import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

import { isMeasured } from "./core/measurement.ts";
import type { JobResult, TrialResult } from "./core/result.ts";

export type JobState =
  | "queued"
  | "provisioning"
  | "running"
  | "completed"
  | "cancelled"
  | "failed"
  | "timed_out"
  | "incomplete";

export interface ActiveTrialStatus {
  /** Harness running this trial; lets a multi-harness view name trials unambiguously. */
  readonly harness?: string;
  readonly task: string;
  readonly attempt: number;
  /** Current provisioning or execution phase of this trial. */
  readonly phase: string;
  /** Last non-empty output line from the trial worker, when streamed. */
  readonly line?: string;
  /** Recent worker output lines, oldest first, bounded. */
  readonly lines?: readonly string[];
  readonly startedAt?: string;
  /** When the current phase began and when output last arrived; lets a UI show staleness. */
  readonly phaseStartedAt?: string;
  readonly lastOutputAt?: string;
}

export interface FinishedTrialStatus {
  readonly harness?: string;
  readonly task: string;
  readonly attempt: number;
  /** null when the trial produced no measurement. */
  readonly reward: number | null;
  readonly agentStatus: string;
  readonly durationMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly error?: string;
}

export interface JobStatus {
  readonly job: string;
  readonly state: JobState;
  readonly harness?: string;
  readonly done: number;
  /** Finished trials that produced no measurement (worker or provisioning failure). Subset of done. */
  readonly failed: number;
  readonly total: number;
  /** Active task#attempt keys; derived from `trials` so the two cannot diverge. */
  readonly running: readonly string[];
  /** Job-level phase, for example the template preparation step while provisioning. */
  readonly phase?: string;
  readonly phaseStartedAt?: string;
  readonly trials: readonly ActiveTrialStatus[];
  /** Trials that already finished, in completion order. */
  readonly finished: readonly FinishedTrialStatus[];
  /** Prepared template snapshot backing the trials, once known. */
  readonly template?: { readonly snapshotId: string; readonly reused: boolean };
  readonly error?: string;
}

export interface JobStatusInput {
  readonly job: string;
  readonly state: JobState;
  readonly harness?: string | undefined;
  readonly done: number;
  readonly failed: number;
  readonly total: number;
  readonly trials: readonly ActiveTrialStatus[];
  readonly finished: readonly FinishedTrialStatus[];
  readonly phase?: string | undefined;
  readonly phaseStartedAt?: string | undefined;
  readonly template?: { readonly snapshotId: string; readonly reused: boolean } | undefined;
  readonly error?: string | undefined;
}

/**
 * Shared JobStatus builder used by local, sandbox, and disk-fallback status producers so every
 * backend emits consistent progress fields (`trials`, `finished`, `failed`, `running`, `harness`).
 */
export function buildJobStatus(input: JobStatusInput): JobStatus {
  const harness = input.harness;
  const trials = input.trials.map((trial) =>
    harness && !trial.harness ? { harness, ...trial } : trial,
  );
  const finished = input.finished.map((trial) =>
    harness && !trial.harness ? { harness, ...trial } : trial,
  );
  const status: {
    job: string;
    state: JobState;
    harness?: string;
    done: number;
    failed: number;
    total: number;
    running: string[];
    phase?: string;
    phaseStartedAt?: string;
    trials: ActiveTrialStatus[];
    finished: FinishedTrialStatus[];
    template?: { readonly snapshotId: string; readonly reused: boolean };
    error?: string;
  } = {
    job: input.job,
    state: input.state,
    done: input.done,
    failed: input.failed,
    total: input.total,
    running: trials.map((trial) => `${trial.task}#${trial.attempt}`),
    trials,
    finished,
  };
  if (harness) status.harness = harness;
  if (input.template) status.template = input.template;
  if (input.phase) status.phase = input.phase;
  if (input.phase && input.phaseStartedAt) status.phaseStartedAt = input.phaseStartedAt;
  if (input.error) status.error = input.error;
  return status;
}

/** Compact progress summary for one finished trial, shared across local and sandbox backends. */
export function finishedTrialStatus(trial: TrialResult, harness?: string): FinishedTrialStatus {
  const finished: {
    harness?: string;
    task: string;
    attempt: number;
    reward: number | null;
    agentStatus: TrialResult["agent"]["status"];
    durationMs: number;
    inputTokens?: number;
    outputTokens?: number;
    error?: string;
  } = {
    task: trial.task,
    attempt: trial.attempt,
    reward: trial.reward,
    agentStatus: trial.agent.status,
    durationMs: Math.max(0, Date.parse(trial.finishedAt) - Date.parse(trial.startedAt)),
  };
  const label = harness ?? trial.harness;
  if (label) finished.harness = label;
  if (trial.usage) {
    finished.inputTokens = trial.usage.inputTokens;
    finished.outputTokens = trial.usage.outputTokens;
  }
  if (trial.error) finished.error = trial.error;
  return finished;
}

interface ActiveLocalTrial {
  readonly task: string;
  readonly attempt: number;
  readonly startedAt: string;
}

interface RegistryEntry {
  readonly job: string;
  harness?: string;
  readonly controller: AbortController;
  readonly total: number;
  readonly pending: { readonly task: string; readonly attempt: number }[];
  readonly running: Map<string, ActiveLocalTrial>;
  readonly finished: FinishedTrialStatus[];
  done: number;
  failed: number;
  state: JobState;
  error?: string;
}

export interface StartJobInput {
  readonly job: string;
  readonly harness?: string;
  readonly tasks: readonly string[];
  readonly attempts: number;
  readonly concurrency: number;
  readonly run: (hooks: {
    readonly signal: AbortSignal;
    readonly onLog: (message: string) => void;
    readonly onTrial: (trial: TrialResult, resumed: boolean) => void;
  }) => Promise<JobResult>;
}

export class JobsRegistry {
  readonly #entries = new Map<string, RegistryEntry>();

  has(job: string): boolean {
    return this.#entries.has(job);
  }

  start(input: StartJobInput): void {
    if (this.#entries.has(input.job)) throw new Error(`job already exists: ${input.job}`);
    const pending = input.tasks.flatMap((task) =>
      Array.from({ length: input.attempts }, (_, index) => ({ task, attempt: index + 1 })),
    );
    const entry: RegistryEntry = {
      job: input.job,
      controller: new AbortController(),
      total: pending.length,
      pending,
      running: new Map(),
      finished: [],
      done: 0,
      failed: 0,
      state: "running",
    };
    if (input.harness) entry.harness = input.harness;
    fillRunning(entry, input.concurrency);
    this.#entries.set(input.job, entry);

    void input
      .run({
        signal: entry.controller.signal,
        onLog: () => {},
        onTrial: (trial) => {
          entry.running.delete(`${trial.task}#${trial.attempt}`);
          entry.finished.push(finishedTrialStatus(trial, entry.harness));
          entry.done++;
          if (!isMeasured(trial)) entry.failed++;
          fillRunning(entry, input.concurrency);
        },
      })
      .then(() => {
        entry.running.clear();
        entry.state = entry.controller.signal.aborted ? "cancelled" : "completed";
      })
      .catch((error: unknown) => {
        entry.running.clear();
        entry.state = entry.controller.signal.aborted ? "cancelled" : "failed";
        entry.error = error instanceof Error ? error.message : String(error);
      });
  }

  async status(job: string, dir: string): Promise<JobStatus | undefined> {
    const entry = this.#entries.get(job);
    if (entry) return statusFromEntry(entry);
    return statusFromDisk(job, dir);
  }

  async cancel(job: string, dir: string): Promise<boolean | undefined> {
    const entry = this.#entries.get(job);
    if (entry) {
      if (entry.state !== "running") return false;
      entry.controller.abort();
      entry.running.clear();
      entry.state = "cancelled";
      return true;
    }
    return (await exists(dir)) ? false : undefined;
  }
}

function fillRunning(entry: RegistryEntry, concurrency: number): void {
  while (entry.running.size < Math.max(1, concurrency)) {
    const next = entry.pending.shift();
    if (!next) break;
    const key = `${next.task}#${next.attempt}`;
    entry.running.set(key, {
      task: next.task,
      attempt: next.attempt,
      startedAt: new Date().toISOString(),
    });
  }
}

function statusFromEntry(entry: RegistryEntry): JobStatus {
  const trials: ActiveTrialStatus[] = [...entry.running.values()].map((trial) => {
    const active: {
      harness?: string;
      task: string;
      attempt: number;
      phase: string;
      startedAt: string;
      phaseStartedAt: string;
    } = {
      task: trial.task,
      attempt: trial.attempt,
      phase: "running",
      startedAt: trial.startedAt,
      phaseStartedAt: trial.startedAt,
    };
    if (entry.harness) active.harness = entry.harness;
    return active;
  });
  return buildJobStatus({
    job: entry.job,
    state: entry.state,
    harness: entry.harness,
    done: entry.done,
    failed: entry.failed,
    total: entry.total,
    trials,
    finished: entry.finished,
    error: entry.error,
  });
}

async function statusFromDisk(job: string, dir: string): Promise<JobStatus | undefined> {
  try {
    const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as JobResult;
    const failed = result.trials.filter((trial) => !isMeasured(trial)).length;
    return buildJobStatus({
      job,
      state: "completed",
      harness: result.harness,
      done: result.trials.length,
      failed,
      total: result.summary.attempts,
      trials: [],
      finished: result.trials.map((trial) => finishedTrialStatus(trial, result.harness)),
    });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  try {
    const metadata = JSON.parse(await readFile(join(dir, "job.json"), "utf8")) as {
      readonly harness?: string;
      readonly tasks: readonly string[];
      readonly attempts: number;
    };
    let done = 0;
    for (const task of metadata.tasks) {
      for (let attempt = 1; attempt <= metadata.attempts; attempt++) {
        if (await exists(join(dir, task, String(attempt), "trial.json"))) done++;
      }
    }
    return buildJobStatus({
      job,
      state: "incomplete",
      harness: metadata.harness,
      done,
      failed: 0,
      total: metadata.tasks.length * metadata.attempts,
      trials: [],
      finished: [],
    });
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
