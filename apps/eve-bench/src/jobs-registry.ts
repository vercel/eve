import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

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
  readonly failed?: number;
  readonly total: number;
  /** Active task#attempt keys; kept for compatibility with `trials`. */
  readonly running: readonly string[];
  /** Job-level phase, for example the template preparation step while provisioning. */
  readonly phase?: string;
  readonly phaseStartedAt?: string;
  readonly trials?: readonly ActiveTrialStatus[];
  /** Trials that already finished, in completion order. */
  readonly finished?: readonly FinishedTrialStatus[];
  /** Prepared template snapshot backing the trials, once known. */
  readonly template?: { readonly snapshotId: string; readonly reused: boolean };
  readonly error?: string;
}

interface RegistryEntry {
  readonly job: string;
  readonly controller: AbortController;
  readonly total: number;
  readonly pending: string[];
  readonly running: Set<string>;
  done: number;
  state: JobState;
  error?: string;
}

export interface StartJobInput {
  readonly job: string;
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
      Array.from({ length: input.attempts }, (_, index) => `${task}#${index + 1}`),
    );
    const entry: RegistryEntry = {
      job: input.job,
      controller: new AbortController(),
      total: pending.length,
      pending,
      running: new Set(),
      done: 0,
      state: "running",
    };
    fillRunning(entry, input.concurrency);
    this.#entries.set(input.job, entry);

    void input
      .run({
        signal: entry.controller.signal,
        onLog: () => {},
        onTrial: (trial) => {
          entry.running.delete(`${trial.task}#${trial.attempt}`);
          entry.done++;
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
    entry.running.add(next);
  }
}

function statusFromEntry(entry: RegistryEntry): JobStatus {
  const status: {
    job: string;
    state: JobStatus["state"];
    done: number;
    total: number;
    running: string[];
    error?: string;
  } = {
    job: entry.job,
    state: entry.state,
    done: entry.done,
    total: entry.total,
    running: [...entry.running],
  };
  if (entry.error) status.error = entry.error;
  return status;
}

async function statusFromDisk(job: string, dir: string): Promise<JobStatus | undefined> {
  try {
    const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as JobResult;
    return {
      job,
      state: "completed",
      done: result.trials.length,
      total: result.summary.attempts,
      running: [],
    };
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  try {
    const metadata = JSON.parse(await readFile(join(dir, "job.json"), "utf8")) as {
      readonly tasks: readonly string[];
      readonly attempts: number;
    };
    let done = 0;
    for (const task of metadata.tasks) {
      for (let attempt = 1; attempt <= metadata.attempts; attempt++) {
        if (await exists(join(dir, task, String(attempt), "trial.json"))) done++;
      }
    }
    return {
      job,
      state: "incomplete",
      done,
      total: metadata.tasks.length * metadata.attempts,
      running: [],
    };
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
