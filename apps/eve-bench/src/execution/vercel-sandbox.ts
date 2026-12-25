import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";

import type { HarnessSettings } from "../core/harness.ts";
import { isEveFamily } from "../core/harness-names.ts";
import { isMeasured } from "../core/measurement.ts";
import { summarize, type JobResult } from "../core/result.ts";
import { scheduleTrials } from "../core/schedule.ts";
import { isRemoteEveSpec } from "../core/subject-eve.ts";
import { summarizeWorkerFailure } from "../core/worker-failure.ts";
import {
  buildJobStatus,
  finishedTrialStatus,
  type ActiveTrialStatus,
  type FinishedTrialStatus,
  type JobStatus,
} from "../jobs-registry.ts";
import { paths } from "../options.ts";
import { UnsupportedRemoteInputError, type JobBackend, type StartJobRequest } from "./backend.ts";
import { createRunnerArchive, runnerDependencyInstallArgs } from "./runner-archive.ts";

export { createRunnerArchive };

interface SandboxCommand {
  readonly cmdId: string;
  readonly exitCode: number | null;
  wait(): Promise<{ readonly exitCode: number; stderr(): Promise<string> }>;
  stderr(): Promise<string>;
  kill(): Promise<unknown>;
  /** Live output stream; optional so fakes and older SDKs without it keep working. */
  logs?(options?: {
    readonly signal?: AbortSignal;
  }): AsyncIterable<{ readonly stream: "stdout" | "stderr"; readonly data: string }>;
}

interface SnapshotHandle {
  readonly snapshotId: string;
  delete(): Promise<void>;
}

interface SandboxHandle {
  readonly fs: {
    writeFile(path: string, content: string | Buffer | Uint8Array): Promise<unknown>;
    /** With "utf8" the SDK returns text; without an encoding it returns the raw bytes. */
    readFile(path: string, encoding?: "utf8"): Promise<string | Uint8Array>;
  };
  /** Optional streaming reader that lets callers enforce a byte cap before buffering the full file. */
  readFileStream?(path: string): Promise<AsyncIterable<Uint8Array | string> | null>;
  snapshot(options?: { readonly expiration?: number }): Promise<SnapshotHandle>;
  runCommand(params: {
    readonly cmd: string;
    readonly args?: string[];
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly sudo?: boolean;
    readonly detached?: boolean;
    readonly timeoutMs?: number;
  }): Promise<
    | SandboxCommand
    | { readonly exitCode: number; stderr(): Promise<string>; stdout?(): Promise<string> }
  >;
  delete(options?: { readonly deleteOrphanSnapshots?: boolean }): Promise<void>;
  /** Replaces the sandbox tags (SDK `Sandbox.update({ tags })`); needed only to keep a template. */
  update?(params: { readonly tags: Record<string, string> }): Promise<void>;
  /** Re-attach to a detached command; optional so fakes without it keep working. */
  getCommand?(cmdId: string): Promise<SandboxCommand>;
}

interface CreateSandboxInput {
  readonly name: string;
  readonly source?:
    | { readonly type: "snapshot"; readonly snapshotId: string }
    | {
        readonly type: "git";
        readonly url: string;
        readonly depth: number;
        readonly revision: string;
      }
    | {
        readonly type: "git";
        readonly url: string;
        readonly username: string;
        readonly password: string;
        readonly depth: number;
        readonly revision: string;
      };
  readonly image?: string;
  readonly timeout: number;
  readonly resources: { readonly vcpus: number };
  readonly persistent: false;
  readonly tags: Record<string, string>;
  readonly teamId?: string;
  readonly projectId?: string;
  readonly token?: string;
}

export interface SandboxAgentSource {
  readonly repository: string;
  readonly url: string;
  readonly revision: string;
  readonly path: string;
  readonly token?: string;
}

export interface SandboxRunProvenance {
  readonly repository: string;
  readonly id: string;
  readonly attempt: number;
  readonly url: string;
}

export interface RunnerArchiveOptions {
  readonly checkout: string;
  readonly requireHead?: boolean;
}

export interface VercelSandboxBackendOptions {
  readonly sourceUrl?: string;
  readonly sourceRevision?: string;
  readonly sourceToken?: string;
  readonly runnerArchive?: RunnerArchiveOptions;
  readonly agentSource?: SandboxAgentSource;
  readonly runProvenance?: SandboxRunProvenance;
  readonly teamId?: string;
  readonly projectId?: string;
  readonly token?: string;
  readonly image?: string;
  readonly timeoutMs?: number;
  readonly vcpus?: number;
  /** @deprecated Use installCommand; retained for hosted configuration compatibility. */
  readonly setupCommand?: string;
  readonly installCommand?: string;
  readonly bootCommand?: string;
  readonly maxTrials?: number;
  readonly maxConcurrency?: number;
  /** Backend-wide active trial sandbox cap across concurrent harness jobs (FIFO interleaved). */
  readonly maxActiveSandboxes?: number;
  /** Shared seed for attempt-major task wave shuffling so peer harnesses time-pair each task. */
  readonly scheduleSeed?: string;
  /** Delay before re-attaching to a worker after a dropped long-poll; tests inject 0. */
  readonly reattachDelayMs?: number;
  /** Base backoff before retrying a sandbox creation the Sandbox API rate-limited (429); tests inject 0. */
  readonly rateLimitRetryDelayMs?: number;
  /** Maximum retries for an unmeasured trial (infra/worker crash, sandbox 404, or collect timeout); tests inject 0. */
  readonly incompleteTrialRetries?: number;
  /** Reuse a kept template snapshot; its recorded key must equal the key computed for this job’s inputs. */
  readonly template?: { readonly snapshotId: string };
  /** Keep the job-created template snapshot and its stopped, tagged sandbox instead of deleting them when the job ends. */
  readonly keepTemplate?: boolean;
  /** Finds the kept template sandbox for a snapshot (SDK `Sandbox.list` by tag); tests inject a fake. */
  readonly lookupTemplate?: (snapshotId: string) => Promise<KeptTemplate | undefined>;
  /** Receives a tar.gz of each trial’s job directory (logs, traces, verifier output) once its worker has run. Best-effort. */
  readonly trialArchiveSink?: (
    trial: { readonly harness: string; readonly task: string; readonly attempt: number },
    archive: Uint8Array,
  ) => Promise<TrialDiagnostics | void>;
  readonly env?: Record<string, string | undefined>;
  readonly createSandbox?: (input: CreateSandboxInput) => Promise<SandboxHandle>;
}

interface SandboxJob {
  readonly job: string;
  readonly harness: string;
  /** The agent under test every eve result records beside its harness (see contenderName). */
  readonly contender: string | undefined;
  readonly total: number;
  readonly controller: AbortController;
  state: JobStatus["state"];
  done: number;
  failed: number;
  finished: FinishedTrialStatus[];
  error?: string;
  result?: JobResult;
  readonly active: Set<SandboxTrial>;
  template?: SandboxHandle;
  templateName?: string;
  snapshot?: SnapshotHandle;
  phase?: string;
  phaseStartedAt?: string;
  templateInfo?: TemplateInfo;
}

type TrialDiagnostics = NonNullable<JobResult["trials"][number]["diagnostics"]>;
const MAX_TRIAL_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_ARCHIVE_DOWNLOADS = 2;
const TRIAL_ARCHIVE_PATH = "/tmp/eve-bench-trial.tgz";
/** Verbatim stderr of a crashed worker, written next to agent.log inside the trial directory. */
export const WORKER_STDERR_FILE = "worker-stderr.log";

export interface TemplateInfo {
  readonly snapshotId: string;
  readonly key: string;
  readonly reused: boolean;
  readonly kept: boolean;
  /** Name of the stopped template sandbox that records the key; present when kept. */
  readonly sandbox?: string;
}

/** Sandbox tags that make a kept template self-describing. */
export const TEMPLATE_KEY_TAG = "eve-bench-template-key";
export const TEMPLATE_SNAPSHOT_TAG = "eve-bench-template-snapshot";
const TEMPLATE_KEY_INPUTS =
  "The key covers the runner revision, agent source, harness, eve, model, reasoning, compaction, task selection, vCPUs, and image; one of them differs.";

export interface KeptTemplate {
  readonly sandbox: string;
  readonly key: string | undefined;
}

export interface TemplateKeyInput {
  readonly runnerRevision: string;
  readonly agentSource?: Pick<SandboxAgentSource, "repository" | "revision" | "path">;
  readonly vcpus: number;
  readonly image: string;
  /** What prepare-harness.ts reads; see harnessPreparationRequest. */
  readonly preparation: HarnessPreparationRequest;
}

/**
 * The worker request fields prepare-harness.ts reads to build the bundle baked into the
 * template: harness, eve, model, reasoning, compaction, agent, and task selection. The template writes
 * exactly this object for prepare-harness.ts, so anything it can read is in the template key.
 */
export interface HarnessPreparationRequest {
  readonly harness: unknown;
  readonly eve: unknown;
  readonly model: unknown;
  readonly reasoning: unknown;
  readonly compaction: unknown;
  readonly agent: unknown;
  readonly dataset: unknown;
  readonly cohort: unknown;
  readonly tasks: unknown;
}

export function harnessPreparationRequest(
  workerRequest: Record<string, unknown>,
): HarnessPreparationRequest {
  const { harness, eve, model, reasoning, compaction, agent, dataset, cohort, tasks } =
    workerRequest;
  return { harness, eve, model, reasoning, compaction, agent, dataset, cohort, tasks };
}

/** Identity of a prepared template: everything baked into the snapshot filesystem and its sizing. */
export function templateKey(input: TemplateKeyInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        runnerRevision: input.runnerRevision,
        repository: input.agentSource?.repository ?? null,
        revision: input.agentSource?.revision ?? null,
        path: input.agentSource?.path ?? null,
        vcpus: input.vcpus,
        image: input.image,
        preparation: input.preparation,
      }),
    )
    .digest("hex");
}

interface SandboxTrial {
  readonly task: string;
  readonly attempt: number;
  sandbox?: SandboxHandle;
  command?: SandboxCommand;
  cleanup?: Promise<void>;
  phase?: string;
  line?: string;
  lines?: string[];
  /** Set once the benchmark worker is launched; failures after this are measured as incomplete, not fatal. */
  workerStarted?: boolean;
  diagnostics?: TrialDiagnostics;
  phaseStartedAt?: string;
  lastOutputAt?: string;
  startedAt?: string;
  retries?: number;
}

const MAX_STATUS_LINE = 200;
const MAX_STATUS_LINES = 5;

const DEFAULT_SOURCE_URL = "https://github.com/vercel-labs/eve-bench.git";
export const DEFAULT_IMAGE = "vercel/sandbox/universal:latest";
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;
const DEFAULT_INCOMPLETE_TRIAL_RETRIES = 2;
/**
 * The vCPU allocation quota ramps with sustained creation (about +500 vCPUs/min each minute), so a
 * burst on an idle team gets 429s that clear within a minute or two. Back off up to 60s per retry,
 * about five minutes in total, before failing the trial.
 */
const RATE_LIMIT_RETRIES = 8;
const RATE_LIMIT_MAX_DELAY_MS = 60_000;
/** Minimum snapshot expiration the Sandbox API accepts (besides 0 = never). */
const SNAPSHOT_EXPIRATION_MS = 24 * 60 * 60 * 1000;
// Provisioning shell lives in real script files next to this module so it can be
// linted and read as shell; the strings are sent verbatim to the Sandbox.
export const DEFAULT_INSTALL_COMMAND = loadScript("./install-sandbox-docker.sh");
export const DEFAULT_BOOT_COMMAND = loadScript("./boot-sandbox.sh");

function loadScript(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

export class VercelSandboxJobBackend implements JobBackend {
  readonly #jobs = new Map<string, SandboxJob>();
  readonly #sourceUrl: string;
  readonly #sourceRevision: string;
  readonly #sourceToken?: string;
  readonly #runnerArchive?: RunnerArchiveOptions;
  readonly #agentSource?: SandboxAgentSource;
  readonly #runProvenance?: SandboxRunProvenance;
  readonly #teamId?: string;
  readonly #projectId?: string;
  readonly #token?: string;
  readonly #image: string;
  readonly #timeoutMs: number;
  readonly #vcpus: number;
  readonly #installCommand: string;
  readonly #bootCommand: string;
  readonly #maxTrials: number;
  readonly #maxConcurrency: number;
  readonly #scheduleSeed?: string;
  readonly #slotLimit?: number;
  #activeSlots = 0;
  readonly #slotWaiters: (() => void)[] = [];
  #activeArchiveDownloads = 0;
  readonly #archiveDownloadWaiters: (() => void)[] = [];
  readonly #reattachDelayMs: number;
  readonly #rateLimitRetryDelayMs: number;
  readonly #incompleteTrialRetries: number;
  readonly #env: Record<string, string | undefined>;
  readonly #createSandbox: (input: CreateSandboxInput) => Promise<SandboxHandle>;
  readonly #template?: { readonly snapshotId: string };
  readonly #keepTemplate: boolean;
  readonly #lookupTemplate: (snapshotId: string) => Promise<KeptTemplate | undefined>;
  readonly #trialArchiveSink?: VercelSandboxBackendOptions["trialArchiveSink"];

  constructor(options: VercelSandboxBackendOptions = {}) {
    this.#sourceUrl =
      options.sourceUrl ?? process.env.EVE_BENCH_SANDBOX_SOURCE_URL ?? DEFAULT_SOURCE_URL;
    this.#sourceRevision =
      options.sourceRevision ??
      process.env.EVE_BENCH_SANDBOX_SOURCE_REVISION ??
      process.env.VERCEL_GIT_COMMIT_SHA ??
      "";
    if (!/^[0-9a-f]{40}$/u.test(this.#sourceRevision)) {
      throw new Error(
        "EVE_BENCH_SANDBOX_SOURCE_REVISION or VERCEL_GIT_COMMIT_SHA must be an immutable 40-character commit SHA",
      );
    }
    this.#sourceToken = options.sourceToken ?? process.env.EVE_BENCH_SANDBOX_SOURCE_TOKEN;
    this.#runnerArchive = options.runnerArchive;
    this.#agentSource = options.agentSource;
    this.#runProvenance = options.runProvenance;
    this.#teamId = options.teamId ?? process.env.VERCEL_TEAM_ID;
    this.#projectId = options.projectId ?? process.env.VERCEL_PROJECT_ID;
    this.#token = options.token ?? process.env.VERCEL_TOKEN;
    if (this.#agentSource) validateAgentSource(this.#agentSource);
    this.#image = options.image ?? process.env.EVE_BENCH_SANDBOX_IMAGE ?? DEFAULT_IMAGE;
    this.#timeoutMs =
      options.timeoutMs ?? readPositiveInteger("EVE_BENCH_SANDBOX_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
    this.#vcpus = options.vcpus ?? readPositiveInteger("EVE_BENCH_SANDBOX_VCPUS", 4);
    this.#installCommand =
      options.installCommand ??
      options.setupCommand ??
      process.env.EVE_BENCH_SANDBOX_INSTALL_COMMAND ??
      process.env.EVE_BENCH_SANDBOX_SETUP_COMMAND ??
      DEFAULT_INSTALL_COMMAND;
    this.#bootCommand =
      options.bootCommand ?? process.env.EVE_BENCH_SANDBOX_BOOT_COMMAND ?? DEFAULT_BOOT_COMMAND;
    this.#maxTrials = options.maxTrials ?? readPositiveInteger("EVE_BENCH_SANDBOX_MAX_TRIALS", 300);
    this.#reattachDelayMs = options.reattachDelayMs ?? 5_000;
    this.#rateLimitRetryDelayMs = options.rateLimitRetryDelayMs ?? 5_000;
    this.#incompleteTrialRetries =
      options.incompleteTrialRetries ??
      readNonNegativeInteger(
        "EVE_BENCH_INCOMPLETE_TRIAL_RETRIES",
        DEFAULT_INCOMPLETE_TRIAL_RETRIES,
      );
    this.#maxConcurrency =
      options.maxConcurrency ?? readPositiveInteger("EVE_BENCH_SANDBOX_MAX_CONCURRENCY", 16);
    this.#slotLimit = options.maxActiveSandboxes;
    this.#scheduleSeed = options.scheduleSeed;
    this.#env = options.env ?? process.env;
    this.#createSandbox = options.createSandbox ?? createVercelSandbox;
    this.#template = options.template;
    this.#keepTemplate = options.keepTemplate ?? false;
    this.#lookupTemplate =
      options.lookupTemplate ??
      ((snapshotId) => lookupKeptTemplate(snapshotId, this.#credentials()));
    this.#trialArchiveSink = options.trialArchiveSink;
  }

  #credentials(): { teamId?: string; projectId?: string; token?: string } {
    const credentials: { teamId?: string; projectId?: string; token?: string } = {};
    if (this.#teamId) credentials.teamId = this.#teamId;
    if (this.#projectId) credentials.projectId = this.#projectId;
    if (this.#token) credentials.token = this.#token;
    return credentials;
  }

  /** Acquires one slot from the shared active-sandbox pool (FIFO), returning false if aborted. */
  async #acquireSlot(signal: AbortSignal): Promise<boolean> {
    if (this.#slotLimit === undefined) return !signal.aborted;
    if (signal.aborted) return false;
    if (this.#activeSlots < this.#slotLimit) {
      this.#activeSlots++;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          this.#releaseSlot();
          resolve(false);
          return;
        }
        resolve(true);
      };
      const onAbort = () => {
        const index = this.#slotWaiters.indexOf(wake);
        if (index !== -1) this.#slotWaiters.splice(index, 1);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#slotWaiters.push(wake);
    });
  }

  #releaseSlot(): void {
    if (this.#slotLimit === undefined) return;
    const next = this.#slotWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.#activeSlots = Math.max(0, this.#activeSlots - 1);
  }

  /** Creates a sandbox, backing off and retrying while the Sandbox API rate-limits vCPU allocation. */
  async #create(input: CreateSandboxInput, signal: AbortSignal): Promise<SandboxHandle> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#createSandbox(input);
      } catch (error) {
        if (signal.aborted || attempt >= RATE_LIMIT_RETRIES || !isRateLimited(error)) throw error;
        const ceiling = Math.min(
          RATE_LIMIT_MAX_DELAY_MS,
          this.#rateLimitRetryDelayMs * 2 ** attempt,
        );
        // Jitter spreads a pool's retries so they do not all land in the same quota window.
        await abortableDelay(ceiling / 2 + Math.random() * (ceiling / 2), signal);
        if (signal.aborted) throw error;
      }
    }
  }

  /** The template key for a request against this backend’s configuration. */
  templateKeyFor(request: StartJobRequest): string {
    return this.#templateKey(remoteWorkerRequest(request, this.#sourceUrl, this.#agentSource));
  }

  #templateKey(workerRequest: Record<string, unknown>): string {
    return templateKey({
      runnerRevision: this.#sourceRevision,
      agentSource: this.#agentSource,
      vcpus: this.#vcpus,
      image: this.#image,
      preparation: harnessPreparationRequest(workerRequest),
    });
  }

  async has(job: string): Promise<boolean> {
    return this.#jobs.has(job);
  }

  async start(request: StartJobRequest): Promise<void> {
    const workerRequest = remoteWorkerRequest(request, this.#sourceUrl, this.#agentSource);
    const trials = request.selection.tasks.length * request.attempts;
    if (
      !Number.isSafeInteger(request.attempts) ||
      request.attempts < 1 ||
      !Number.isSafeInteger(trials) ||
      trials < 1 ||
      trials > this.#maxTrials
    ) {
      throw new UnsupportedRemoteInputError(
        `Hosted jobs require 1–${this.#maxTrials} trials; requested ${trials}`,
      );
    }
    if (
      !Number.isSafeInteger(request.concurrency) ||
      request.concurrency < 1 ||
      request.concurrency > this.#maxConcurrency
    ) {
      throw new UnsupportedRemoteInputError(
        `Hosted concurrency must be an integer from 1 to ${this.#maxConcurrency} active Sandboxes`,
      );
    }
    if (this.#jobs.has(request.job)) throw new Error(`job already exists: ${request.job}`);
    const entry: SandboxJob = {
      job: request.job,
      harness: request.harness,
      contender: resolvedContender(
        request.harness,
        typeof workerRequest.agent === "string" ? workerRequest.agent : undefined,
      ),
      total: request.selection.tasks.length * request.attempts,
      controller: new AbortController(),
      state: "queued",
      done: 0,
      failed: 0,
      finished: [],
      active: new Set(),
    };
    this.#jobs.set(request.job, entry);
    void this.#run(entry, request, workerRequest);
  }

  async status(job: string): Promise<JobStatus | undefined> {
    const entry = this.#jobs.get(job);
    if (!entry) return undefined;
    const trials: ActiveTrialStatus[] = entry.controller.signal.aborted
      ? []
      : [...entry.active].map((trial) => {
          const activeTrial: {
            harness: string;
            task: string;
            attempt: number;
            phase: string;
            line?: string;
            lines?: string[];
            startedAt?: string;
            phaseStartedAt?: string;
            lastOutputAt?: string;
          } = {
            harness: entry.harness,
            task: trial.task,
            attempt: trial.attempt,
            phase: trial.phase ?? "queued",
          };
          if (trial.line) activeTrial.line = trial.line;
          if (trial.lines?.length) activeTrial.lines = [...trial.lines];
          if (trial.startedAt) activeTrial.startedAt = trial.startedAt;
          if (trial.phaseStartedAt) activeTrial.phaseStartedAt = trial.phaseStartedAt;
          if (trial.lastOutputAt) activeTrial.lastOutputAt = trial.lastOutputAt;
          return activeTrial;
        });
    return buildJobStatus({
      job,
      state: entry.state,
      harness: entry.harness,
      done: entry.done,
      failed: entry.failed,
      total: entry.total,
      trials,
      finished: entry.finished,
      template: entry.templateInfo
        ? { snapshotId: entry.templateInfo.snapshotId, reused: entry.templateInfo.reused }
        : undefined,
      phase: entry.phase,
      phaseStartedAt: entry.phaseStartedAt,
      error: entry.error,
    });
  }

  async result(job: string): Promise<JobResult | undefined> {
    return this.#jobs.get(job)?.result;
  }

  async cancel(job: string): Promise<boolean | undefined> {
    const entry = this.#jobs.get(job);
    if (!entry) return undefined;
    if (entry.state !== "queued" && entry.state !== "provisioning" && entry.state !== "running") {
      return false;
    }
    entry.state = "cancelled";
    entry.controller.abort();
    await Promise.allSettled([
      ...[...entry.active].map((trial) => this.#dispose(trial)),
      this.#disposeResources(entry),
    ]);
    return true;
  }

  async #disposeResources(entry: SandboxJob): Promise<void> {
    const template = entry.template;
    const snapshot = entry.snapshot;
    entry.template = undefined;
    entry.snapshot = undefined;
    await Promise.allSettled(
      [
        // A kept template sandbox stays (stopped, tagged) so later runs can validate the snapshot's key.
        entry.templateInfo?.kept ? undefined : template?.delete({ deleteOrphanSnapshots: false }),
        // Reused snapshots wrap a no-op delete; kept snapshots are left for later jobs.
        entry.templateInfo?.kept ? undefined : snapshot?.delete(),
      ].filter((cleanup): cleanup is Promise<void> => cleanup !== undefined),
    );
  }

  async #dispose(trial: SandboxTrial): Promise<void> {
    if (trial.cleanup) return trial.cleanup;
    const sandbox = trial.sandbox;
    if (!sandbox) return;
    trial.cleanup = (async () => {
      await trial.command?.kill().catch(() => undefined);
      // Never reap snapshots from a trial: every trial Sandbox is restored from the job's
      // shared template snapshot, and `deleteOrphanSnapshots: true` here deleted it as soon
      // as the first wave finished, leaving later trials with an empty filesystem.
      await sandbox.delete({ deleteOrphanSnapshots: false });
    })();
    return trial.cleanup;
  }

  async #run(
    entry: SandboxJob,
    request: StartJobRequest,
    workerRequest: Record<string, unknown>,
  ): Promise<void> {
    try {
      const key = this.#templateKey(workerRequest);
      if (this.#template) {
        const { snapshotId } = this.#template;
        const kept = await this.#lookupTemplate(snapshotId);
        if (!kept || !kept.key) {
          throw new Error(
            `Template ${snapshotId} cannot be validated: its template sandbox ${kept?.sandbox ?? "(unknown)"} is gone or untagged. Re-create it with --keep-template.`,
          );
        }
        if (kept.key !== key) {
          throw new Error(
            `Template ${snapshotId} was built for a different configuration (recorded key ${kept.key}, this run needs ${key}). ${TEMPLATE_KEY_INPUTS} Drop --template, or pass a template kept for this configuration.`,
          );
        }
        entry.snapshot = { snapshotId, async delete() {} };
        entry.templateInfo = { snapshotId, key, reused: true, kept: true, sandbox: kept.sandbox };
      } else {
        entry.state = "provisioning";
        await this.#provisionTemplate(entry, key, workerRequest);
        if (entry.snapshot) {
          const templateInfo: {
            snapshotId: string;
            key: string;
            reused: boolean;
            kept: boolean;
            sandbox?: string;
          } = {
            snapshotId: entry.snapshot.snapshotId,
            key,
            reused: false,
            kept: this.#keepTemplate,
          };
          if (this.#keepTemplate && entry.templateName) templateInfo.sandbox = entry.templateName;
          entry.templateInfo = templateInfo;
        }
      }
      if (entry.controller.signal.aborted) return;
      entry.state = "running";
      const queue: SandboxTrial[] = scheduleTrials(
        request.selection.tasks,
        request.attempts,
        this.#scheduleSeed ?? request.dataset ?? request.cohort ?? "eve-bench",
      ).map(({ task, attempt }) => ({ task, attempt }));
      const trials: JobResult["trials"][number][] = [];
      const completed: JobResult[] = [];
      await Promise.all(
        Array.from({ length: Math.min(request.concurrency, queue.length) }, async () => {
          while (!entry.controller.signal.aborted) {
            const trial = queue.shift();
            if (!trial) return;
            const acquired = await this.#acquireSlot(entry.controller.signal);
            if (!acquired) return;
            trial.startedAt = new Date().toISOString();
            entry.active.add(trial);
            try {
              const result = await this.#runTrial(entry, trial, {
                ...workerRequest,
                tasks: [trial.task],
                attempts: 1,
                concurrency: 1,
              });
              if (result && !entry.controller.signal.aborted) {
                const measured: JobResult["trials"][number] = trial.diagnostics
                  ? { ...result.trials[0]!, diagnostics: trial.diagnostics }
                  : { ...result.trials[0]! };
                const retries = trial.retries ?? 0;
                if (
                  retries < this.#incompleteTrialRetries &&
                  shouldRetryUnmeasuredTrial(measured)
                ) {
                  trial.retries = retries + 1;
                  resetTrialForRetry(trial);
                  queue.push(trial);
                } else {
                  completed.push(result);
                  trials.push(measured);
                  entry.finished.push(finishedTrialStatus(measured, entry.harness));
                  entry.done++;
                }
              }
            } catch (error) {
              if (!entry.controller.signal.aborted) {
                const message = `${trial.phase ?? "trial cleanup"}: ${error instanceof Error ? error.message : String(error)}`;
                if (!trial.workerStarted && entry.done === 0) {
                  entry.error = truncate(`${trial.task}#${trial.attempt}: ${message}`);
                  entry.controller.abort();
                  await Promise.allSettled(
                    [...entry.active].map((active) => this.#dispose(active)),
                  );
                } else {
                  const retries = trial.retries ?? 0;
                  if (retries < this.#incompleteTrialRetries) {
                    trial.retries = retries + 1;
                    resetTrialForRetry(trial);
                    queue.push(trial);
                  } else {
                    const incomplete = incompleteTrial(
                      request,
                      entry.harness,
                      trial,
                      truncate(message),
                    );
                    trials.push(incomplete);
                    entry.finished.push(finishedTrialStatus(incomplete, entry.harness));
                    entry.done++;
                    entry.failed++;
                  }
                }
              }
            } finally {
              entry.active.delete(trial);
              this.#releaseSlot();
            }
          }
        }),
      );
      if (entry.controller.signal.aborted && !entry.error) return;
      if (entry.error) throw new Error(entry.error);
      if (trials.length !== entry.total) throw new Error("Sandbox trial results are incomplete");
      trials.sort((a, b) => a.task.localeCompare(b.task) || a.attempt - b.attempt);
      const first = completed[0];
      const harnessSettings = agreedHarnessSettings(completed);
      const subjectEve = agreedSubjectEve(completed);
      const execution: {
        attempts: number;
        concurrency: number;
        nativeBuild: boolean;
        topology: "sandbox-per-trial";
        snapshot: boolean;
        vcpus: number;
        template?: TemplateInfo;
      } = {
        attempts: request.attempts,
        concurrency: request.concurrency,
        nativeBuild: request.nativeBuild,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: this.#vcpus,
      };
      if (entry.templateInfo) execution.template = entry.templateInfo;
      const provenance: {
        harness: Record<string, unknown>;
        harnessSettings?: HarnessSettings;
        subjectEve?: NonNullable<JobResult["provenance"]>["subjectEve"];
        verifiers: Record<string, string>;
        execution: typeof execution;
        runner: { repository: string; revision: string };
        source?: { repository: string; revision: string; path: string };
        run?: NonNullable<JobResult["provenance"]>["run"];
      } = {
        harness: first?.provenance?.harness ?? {},
        verifiers: Object.assign({}, ...completed.map((result) => result.provenance?.verifiers)),
        execution,
        runner: { repository: this.#sourceUrl, revision: this.#sourceRevision },
      };
      if (harnessSettings) provenance.harnessSettings = harnessSettings;
      if (subjectEve) provenance.subjectEve = subjectEve;
      if (this.#agentSource) {
        provenance.source = {
          repository: this.#agentSource.repository,
          revision: this.#agentSource.revision,
          path: this.#agentSource.path,
        };
      }
      if (this.#runProvenance) provenance.run = this.#runProvenance;
      const finalResult: {
        job: string;
        dataset: JobResult["dataset"];
        harness: string;
        contender?: string;
        model: string;
        trials: JobResult["trials"];
        summary: JobResult["summary"];
        provenance: JobResult["provenance"];
      } = {
        job: request.job,
        dataset: first?.dataset ?? datasetIdentity(request),
        harness: first?.harness ?? entry.harness,
        model: first?.model ?? request.model,
        trials,
        summary: summarize(trials),
        provenance,
      };
      if (entry.contender) finalResult.contender = entry.contender;
      entry.result = finalResult;
      entry.state = "completed";
    } catch (error) {
      if (entry.state !== "cancelled") {
        entry.state = "failed";
        entry.error = truncate(error instanceof Error ? error.message : String(error));
      }
    } finally {
      await this.#disposeResources(entry);
    }
  }

  async #provisionTemplate(
    entry: SandboxJob,
    key: string,
    workerRequest: Record<string, unknown>,
  ): Promise<void> {
    let phase = setPhase(entry, "archive runner source");
    try {
      const runnerArchive = this.#runnerArchive
        ? await createRunnerArchive(
            this.#runnerArchive.checkout,
            this.#sourceRevision,
            this.#runnerArchive.requireHead ?? false,
          )
        : undefined;
      phase = setPhase(
        entry,
        runnerArchive ? "create template sandbox" : "create template sandbox and clone runner",
      );
      const tags: Record<string, string> = { app: "eve-bench", job: sandboxJobTag(entry.job) };
      if (this.#keepTemplate) tags[TEMPLATE_KEY_TAG] = key;
      const name = sandboxName(`${entry.job}:template`);
      const createInput: CreateSandboxInput & {
        source?: CreateSandboxInput["source"];
      } = {
        name,
        image: this.#image,
        timeout: this.#timeoutMs,
        resources: { vcpus: this.#vcpus },
        persistent: false,
        tags,
        ...this.#credentials(),
      };
      if (!runnerArchive) {
        createInput.source = this.#sourceToken
          ? {
              type: "git" as const,
              url: this.#sourceUrl,
              username: "x-access-token",
              password: this.#sourceToken,
              depth: 1,
              revision: this.#sourceRevision,
            }
          : {
              type: "git" as const,
              url: this.#sourceUrl,
              depth: 1,
              revision: this.#sourceRevision,
            };
      }
      const sandbox = await this.#create(createInput, entry.controller.signal);
      entry.template = sandbox;
      entry.templateName = name;
      if (entry.controller.signal.aborted) {
        await sandbox.delete({ deleteOrphanSnapshots: true }).catch(() => undefined);
        entry.template = undefined;
        return;
      }
      const cwd = repositoryDirectory(this.#sourceUrl);
      if (runnerArchive) {
        phase = setPhase(entry, "upload and extract runner archive");
        await sandbox.fs.writeFile("/tmp/eve-bench-runner.tar.gz", runnerArchive);
        await runChecked(sandbox, {
          cmd: "bash",
          args: [
            "-lc",
            'set -euo pipefail; rm -rf "$RUNNER_DIR"; mkdir -p "$RUNNER_DIR"; tar -xzf /tmp/eve-bench-runner.tar.gz -C "$RUNNER_DIR"',
          ],
          cwd: "/vercel",
          env: { RUNNER_DIR: cwd },
          timeoutMs: Math.min(this.#timeoutMs, 2 * 60 * 1000),
        });
      }
      phase = setPhase(entry, "install docker");
      await runChecked(sandbox, {
        cmd: "bash",
        args: ["-lc", this.#installCommand],
        cwd,
        sudo: true,
        timeoutMs: Math.min(this.#timeoutMs, 10 * 60 * 1000),
      });
      phase = setPhase(entry, "configure template boot");
      await runChecked(sandbox, {
        cmd: "bash",
        args: ["-lc", this.#bootCommand],
        cwd,
        sudo: true,
        timeoutMs: 60_000,
      });
      phase = setPhase(entry, "install runner dependencies");
      const installArgs = this.#runnerArchive
        ? await runnerDependencyInstallArgs(this.#runnerArchive.checkout)
        : ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
      await runChecked(sandbox, {
        cmd: "npm",
        args: installArgs,
        cwd,
        timeoutMs: Math.min(this.#timeoutMs, 10 * 60 * 1000),
      });
      if (this.#agentSource) {
        phase = setPhase(
          entry,
          `checkout agent source ${this.#agentSource.repository}@${this.#agentSource.revision.slice(0, 12)}`,
        );
        await checkoutAgentSource(sandbox, this.#agentSource, this.#timeoutMs);
        phase = setPhase(
          entry,
          `prepare agent ${this.#agentSource.path} (install workspace dependencies and build)`,
        );
        const skipBuild =
          typeof workerRequest.eve === "string" && /^\d+\.\d+\.\d+/u.test(workerRequest.eve);
        const prepareArgs = ["src/execution/prepare-agent.ts", "/tmp/eve-bench-agent-source"];
        if (skipBuild) prepareArgs.push("--skip-build");
        prepareArgs.push(this.#agentSource.path);
        await runChecked(sandbox, {
          cmd: "node",
          args: prepareArgs,
          cwd,
          env: forwardedPreparationEnv(this.#env),
          timeoutMs: Math.min(this.#timeoutMs, 15 * 60 * 1000),
        });
      }
      if (entry.controller.signal.aborted) return;
      phase = setPhase(entry, "start template docker daemon");
      const templateDaemon = await sandbox.runCommand({
        cmd: "dockerd",
        args: ["--host=unix:///var/run/docker.sock"],
        cwd,
        sudo: true,
        detached: true,
        timeoutMs: this.#timeoutMs,
      });
      if (!("wait" in templateDaemon))
        throw new Error("Template Docker daemon did not start in detached mode");
      await runChecked(sandbox, {
        cmd: "bash",
        args: [
          "-lc",
          "for attempt in $(seq 1 60); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1",
        ],
        cwd,
        timeoutMs: 65_000,
      });
      phase = setPhase(entry, "prepare benchmark harness bundle");
      await sandbox.fs.writeFile(
        "/tmp/eve-bench-harness-request.json",
        `${JSON.stringify(harnessPreparationRequest(workerRequest))}\n`,
      );
      const prepareHarnessEnv: Record<string, string> = {
        ...forwardedPreparationEnv(this.#env),
        ...forwardedModelEnv(this.#env),
      };
      if (this.#agentSource) {
        prepareHarnessEnv.EVE_BENCH_AGENT_SOURCE_ROOT = "/tmp/eve-bench-agent-source";
        prepareHarnessEnv.EVE_BENCH_AGENT_SOURCE_REVISION = this.#agentSource.revision;
        if (this.#agentSource.token) {
          prepareHarnessEnv.EVE_BENCH_CALLER_SOURCE_TOKEN = this.#agentSource.token;
        }
      }
      await runChecked(sandbox, {
        cmd: "node",
        args: [
          "src/execution/prepare-harness.ts",
          "/tmp/eve-bench-harness-request.json",
          join(cwd, ".generated", "prepared-harness-bundle.json"),
        ],
        cwd,
        env: prepareHarnessEnv,
        timeoutMs: Math.min(this.#timeoutMs, 20 * 60 * 1000),
      });
      if (entry.controller.signal.aborted) return;
      phase = setPhase(entry, "snapshot prepared template");
      // The snapshot is deleted explicitly when the job ends; the expiration is only a
      // safety net for a crashed control plane. Vercel requires 0 or at least one day.
      entry.snapshot = await sandbox.snapshot({ expiration: SNAPSHOT_EXPIRATION_MS });
      if (this.#keepTemplate) {
        // Snapshotting stops the sandbox (SDK: "this sandbox will be stopped as part of the snapshot
        // creation process"). It stays, tagged with its key and snapshot, so a later --template run
        // can read the key back; #disposeResources leaves it alone.
        phase = setPhase(entry, "tag kept template sandbox");
        if (!sandbox.update) throw new Error("sandbox handle cannot update tags");
        await sandbox.update({
          tags: { ...tags, [TEMPLATE_SNAPSHOT_TAG]: entry.snapshot.snapshotId },
        });
      } else {
        await sandbox.delete({ deleteOrphanSnapshots: false });
        entry.template = undefined;
      }
      clearPhase(entry);
    } catch (error) {
      throw new Error(`${phase}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #runTrial(
    entry: SandboxJob,
    trial: SandboxTrial,
    workerRequest: Record<string, unknown>,
  ): Promise<JobResult | undefined> {
    try {
      const snapshot = entry.snapshot;
      if (!snapshot) throw new Error("prepared template snapshot is unavailable");
      setPhase(trial, "create trial sandbox from snapshot");
      const sandbox = await this.#create(
        {
          name: sandboxName(
            trial.retries
              ? `${entry.job}:${trial.task}:${trial.attempt}:retry-${trial.retries}`
              : `${entry.job}:${trial.task}:${trial.attempt}`,
          ),
          source: { type: "snapshot", snapshotId: snapshot.snapshotId },
          timeout: this.#timeoutMs,
          resources: { vcpus: this.#vcpus },
          persistent: false,
          tags: { app: "eve-bench", job: sandboxJobTag(entry.job) },
          ...this.#credentials(),
        },
        entry.controller.signal,
      );
      trial.sandbox = sandbox;
      if (entry.controller.signal.aborted) return;

      const cwd = repositoryDirectory(this.#sourceUrl);
      setPhase(trial, "configure trial boot");
      await runChecked(sandbox, {
        cmd: "bash",
        args: ["-lc", this.#bootCommand],
        cwd,
        sudo: true,
        timeoutMs: 60_000,
      });
      setPhase(trial, "start docker daemon");
      const daemon = await sandbox.runCommand({
        cmd: "dockerd",
        args: ["--host=unix:///var/run/docker.sock"],
        cwd,
        sudo: true,
        detached: true,
        timeoutMs: this.#timeoutMs,
      });
      if (!("wait" in daemon)) throw new Error("Docker daemon did not start in detached mode");
      await runChecked(sandbox, {
        cmd: "bash",
        args: [
          "-lc",
          "for attempt in $(seq 1 60); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1",
        ],
        cwd,
        timeoutMs: 65_000,
      });
      const preparedRaw = await sandbox.fs.readFile(
        join(cwd, ".generated", "prepared-harness-bundle.json"),
        "utf8",
      );
      const preparedBundle = JSON.parse(
        typeof preparedRaw === "string" ? preparedRaw : Buffer.from(preparedRaw).toString("utf8"),
      );
      await sandbox.fs.writeFile(
        "/tmp/eve-bench-request.json",
        `${JSON.stringify({ request: workerRequest, preparedBundle })}\n`,
      );
      if (entry.controller.signal.aborted) return;

      entry.state = "running";
      trial.workerStarted = true;
      setPhase(trial, "starting benchmark worker");
      const workerEnv: Record<string, string> = { ...forwardedModelEnv(this.#env) };
      if (this.#agentSource) {
        workerEnv.EVE_BENCH_AGENT_SOURCE_ROOT = "/tmp/eve-bench-agent-source";
        workerEnv.EVE_BENCH_AGENT_SOURCE_REVISION = this.#agentSource.revision;
      }
      const command = await sandbox.runCommand({
        cmd: "node",
        args: ["src/sandbox-worker.ts", "/tmp/eve-bench-request.json"],
        cwd,
        env: workerEnv,
        detached: true,
        timeoutMs: this.#timeoutMs,
      });
      if (!("wait" in command)) throw new Error("Benchmark worker did not start in detached mode");
      trial.command = command;
      if (entry.controller.signal.aborted) {
        await command.kill().catch(() => undefined);
        return;
      }
      const streaming = followOutput(command, trial, entry.controller.signal);
      const finished = await waitResilient(
        sandbox,
        command,
        entry.controller.signal,
        this.#timeoutMs,
        this.#reattachDelayMs,
      );
      await streaming;
      trial.command = undefined;
      if (entry.controller.signal.aborted) return;
      if (finished.exitCode !== 0) {
        const stderr = await finished.stderr();
        await this.#keepWorkerStderr(sandbox, entry, trial, stderr);
        throw new Error(
          `Sandbox benchmark worker exited ${finished.exitCode}: ${summarizeWorkerFailure(stderr)}`,
        );
      }
      const raw = await sandbox.fs.readFile(
        join(cwd, ".generated", "jobs", entry.job, "result.json"),
        "utf8",
      );
      const result = JSON.parse(
        typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"),
      ) as JobResult;
      if (entry.controller.signal.aborted) return;
      const returned = result.trials;
      if (
        result.job !== entry.job ||
        result.harness !== entry.harness ||
        result.contender !== entry.contender ||
        result.model !== workerRequest.model ||
        returned.length !== 1 ||
        returned[0]?.task !== trial.task ||
        returned[0]?.attempt !== 1
      ) {
        throw new Error("Sandbox result does not match its assigned trial");
      }
      const trialProvenance: {
        execution: NonNullable<JobResult["provenance"]>["execution"];
        harness: Record<string, unknown>;
        harnessSettings?: HarnessSettings;
        subjectEve?: NonNullable<JobResult["provenance"]>["subjectEve"];
        verifiers: Record<string, string>;
        runner: { repository: string; revision: string };
        source?: { repository: string; revision: string; path: string };
        run?: NonNullable<JobResult["provenance"]>["run"];
      } = {
        ...result.provenance,
        execution: result.provenance?.execution ?? {
          attempts: Number(workerRequest.attempts),
          concurrency: Number(workerRequest.concurrency),
          nativeBuild: Boolean(workerRequest.nativeBuild),
        },
        harness: result.provenance?.harness ?? {},
        verifiers: result.provenance?.verifiers ?? {},
        runner: { repository: this.#sourceUrl, revision: this.#sourceRevision },
      };
      if (result.provenance?.harnessSettings) {
        trialProvenance.harnessSettings = result.provenance.harnessSettings;
      }
      if (result.provenance?.subjectEve) {
        trialProvenance.subjectEve = result.provenance.subjectEve;
      }
      if (this.#agentSource) {
        trialProvenance.source = {
          repository: this.#agentSource.repository,
          revision: this.#agentSource.revision,
          path: this.#agentSource.path,
        };
      }
      if (this.#runProvenance) trialProvenance.run = this.#runProvenance;
      return {
        ...result,
        trials: [{ ...returned[0], attempt: trial.attempt }],
        provenance: trialProvenance,
      };
    } finally {
      // Pull logs and traces out before the trial sandbox is deleted, on success and on failure alike.
      if (
        trial.workerStarted &&
        trial.sandbox &&
        !entry.controller.signal.aborted &&
        this.#trialArchiveSink
      ) {
        trial.diagnostics = await this.#archiveTrial(trial.sandbox, entry, trial);
      }
      await this.#dispose(trial);
    }
  }

  /**
   * The thrown error carries only a summary; the full worker stderr lands in the trial directory
   * so it travels with the archived diagnostics. Best-effort: never changes the failure itself.
   */
  async #keepWorkerStderr(
    sandbox: SandboxHandle,
    entry: SandboxJob,
    trial: SandboxTrial,
    stderr: string,
  ): Promise<void> {
    if (!this.#trialArchiveSink) return;
    const trialDir = join(
      repositoryDirectory(this.#sourceUrl),
      ".generated",
      "jobs",
      entry.job,
      trial.task,
      "1",
    );
    try {
      await runChecked(sandbox, { cmd: "mkdir", args: ["-p", trialDir], timeoutMs: 10_000 });
      await sandbox.fs.writeFile(join(trialDir, WORKER_STDERR_FILE), stderr);
    } catch {
      // The summary in the error is still reported; only the verbatim copy is lost.
    }
  }

  async #withArchiveDownloadSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.#activeArchiveDownloads >= MAX_CONCURRENT_ARCHIVE_DOWNLOADS) {
      await new Promise<void>((resolveWait) => {
        this.#archiveDownloadWaiters.push(resolveWait);
      });
    } else {
      this.#activeArchiveDownloads++;
    }
    try {
      return await run();
    } finally {
      const next = this.#archiveDownloadWaiters.shift();
      if (next) next();
      else this.#activeArchiveDownloads = Math.max(0, this.#activeArchiveDownloads - 1);
    }
  }

  async #archiveTrial(
    sandbox: SandboxHandle,
    entry: SandboxJob,
    trial: SandboxTrial,
  ): Promise<TrialDiagnostics> {
    const sink = this.#trialArchiveSink;
    if (!sink) return { archived: false, note: "no archive sink configured" };
    try {
      const jobDir = join(repositoryDirectory(this.#sourceUrl), ".generated", "jobs", entry.job);
      await runChecked(sandbox, {
        cmd: "tar",
        args: ["-czf", TRIAL_ARCHIVE_PATH, "-C", jobDir, trial.task],
        timeoutMs: 120_000,
      });
      // Check compressed archive size inside the sandbox before transferring bytes to the controller.
      const sizeCheck = await sandbox.runCommand({
        cmd: "wc",
        args: ["-c", TRIAL_ARCHIVE_PATH],
        timeoutMs: 10_000,
      });
      if (
        sizeCheck.exitCode === 0 &&
        "stdout" in sizeCheck &&
        typeof sizeCheck.stdout === "function"
      ) {
        const remoteSize = Number.parseInt(
          (await sizeCheck.stdout()).trim().split(/\s+/u)[0] ?? "",
          10,
        );
        if (Number.isSafeInteger(remoteSize) && remoteSize > MAX_TRIAL_ARCHIVE_BYTES) {
          return {
            archived: false,
            note: `trial archive skipped: ${remoteSize} bytes exceeds the ${MAX_TRIAL_ARCHIVE_BYTES}-byte limit`,
          };
        }
      }
      return await this.#withArchiveDownloadSlot(async () => {
        const archive = await readSandboxArchiveBounded(
          sandbox,
          TRIAL_ARCHIVE_PATH,
          MAX_TRIAL_ARCHIVE_BYTES,
        );
        if (archive.oversized !== undefined) {
          return {
            archived: false,
            note: `trial archive skipped: ${archive.oversized} bytes exceeds the ${MAX_TRIAL_ARCHIVE_BYTES}-byte limit`,
          };
        }
        const outcome = await sink(
          { harness: entry.harness, task: trial.task, attempt: trial.attempt },
          archive.bytes,
        );
        return outcome ?? { archived: true };
      });
    } catch (error) {
      return {
        archived: false,
        note: truncate(
          `trial archive failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      };
    }
  }
}

function incompleteTrial(
  request: StartJobRequest,
  harness: string,
  trial: SandboxTrial,
  error: string,
): JobResult["trials"][number] {
  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(
    0,
    Date.parse(finishedAt) - Date.parse(trial.startedAt ?? finishedAt),
  );
  const workerStarted = trial.workerStarted === true;
  const incomplete: {
    task: string;
    attempt: number;
    harness: string;
    model: string;
    reward: null;
    agent: { status: "failed" | "skipped"; exitCode: null; durationMs: number };
    verifier: { status: "skipped"; exitCode: null; durationMs: number };
    error: string;
    diagnostics?: TrialDiagnostics;
    startedAt: string;
    finishedAt: string;
  } = {
    task: trial.task,
    attempt: trial.attempt,
    harness,
    model: request.model,
    reward: null,
    agent: {
      status: workerStarted ? "failed" : "skipped",
      exitCode: null,
      durationMs: workerStarted ? durationMs : 0,
    },
    verifier: { status: "skipped", exitCode: null, durationMs: 0 },
    error,
    startedAt: trial.startedAt ?? finishedAt,
    finishedAt,
  };
  if (trial.diagnostics) incomplete.diagnostics = trial.diagnostics;
  return incomplete;
}

function datasetIdentity(request: StartJobRequest): JobResult["dataset"] {
  return {
    name: request.selection.lock.name,
    version: request.selection.lock.version,
    commit: request.selection.lock.sources
      .map((source) => (source.kind === "git" ? source.commit : `path:${source.dir}`))
      .join(","),
  };
}

async function readSandboxArchiveBounded(
  sandbox: SandboxHandle,
  path: string,
  maxBytes: number,
): Promise<
  { readonly bytes: Uint8Array; readonly oversized?: undefined } | { readonly oversized: number }
> {
  if (sandbox.readFileStream) {
    const stream = await sandbox.readFileStream(path);
    if (!stream) throw new Error(`sandbox archive ${path} is missing`);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw)
        ? raw
        : typeof raw === "string"
          ? Buffer.from(raw, "binary")
          : Buffer.from(raw);
      total += chunk.byteLength;
      if (total > maxBytes) {
        return { oversized: total };
      }
      chunks.push(chunk);
    }
    return { bytes: Buffer.concat(chunks) };
  }
  const read = await sandbox.fs.readFile(path);
  const archive = typeof read === "string" ? Buffer.from(read, "binary") : read;
  if (archive.byteLength > maxBytes) return { oversized: archive.byteLength };
  return { bytes: archive };
}

async function createVercelSandbox(input: CreateSandboxInput): Promise<SandboxHandle> {
  const { Sandbox } = await import("@vercel/sandbox");
  const created = await Sandbox.create(input as Parameters<typeof Sandbox.create>[0]);
  return {
    fs: {
      writeFile: (path, content) => created.fs.writeFile(path, content),
      readFile: (path, encoding) =>
        encoding ? created.fs.readFile(path, encoding) : created.fs.readFile(path),
    },
    readFileStream: (path) => created.readFile({ path }),
    snapshot: (options) => created.snapshot(options),
    runCommand: (params) => created.runCommand(params),
    delete: (options) => created.delete(options),
    update: (params) => created.update(params),
    getCommand: (cmdId) => created.getCommand(cmdId),
  };
}

/** The kept template sandbox is the one tagged with this snapshot id; its key tag was set at creation. */
async function lookupKeptTemplate(
  snapshotId: string,
  credentials: { teamId?: string; projectId?: string; token?: string },
): Promise<KeptTemplate | undefined> {
  const { Sandbox } = await import("@vercel/sandbox");
  const page = await Sandbox.list({
    ...credentials,
    limit: 2,
    tags: { [TEMPLATE_SNAPSHOT_TAG]: snapshotId },
  });
  const sandbox = page.sandboxes[0];
  return sandbox ? { sandbox: sandbox.name, key: sandbox.tags?.[TEMPLATE_KEY_TAG] } : undefined;
}

async function runChecked(
  sandbox: SandboxHandle,
  input: Parameters<SandboxHandle["runCommand"]>[0],
): Promise<void> {
  const result = await sandbox.runCommand(input);
  if (result.exitCode !== 0) {
    throw new Error(
      `${input.cmd} exited ${result.exitCode}: ${commandStderrSummary(await result.stderr())}`,
    );
  }
}

export function remoteWorkerRequest(
  request: StartJobRequest,
  sourceUrl: string,
  agentSource?: SandboxAgentSource,
): Record<string, unknown> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(request.job)) {
    throw new UnsupportedRemoteInputError(
      "Hosted job names must use 1-128 letters, digits, dots, underscores, or hyphens",
    );
  }
  if (request.taskDirs?.length) {
    throw new UnsupportedRemoteInputError(
      "Hosted jobs do not accept taskDir or taskDirs; use a checked-in dataset task",
    );
  }
  if (!isRemoteEveSpec(request.eve)) {
    throw new UnsupportedRemoteInputError(
      "Hosted eve jobs require installed, latest, an exact published version, or a https://pkg.eve.dev/.../eve.tgz URL",
    );
  }
  let agent: string | undefined;
  if (agentSource) {
    agent = join("/tmp/eve-bench-agent-source", agentSource.path);
  } else if (request.agent) {
    const rel = relative(paths.packageRoot, request.agent);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new UnsupportedRemoteInputError(
        "Hosted jobs require an agent checked into eve-bench or an explicit external source",
      );
    }
    agent = join(repositoryDirectory(sourceUrl), rel);
  } else if (isEveFamily(request.harness)) {
    throw new UnsupportedRemoteInputError(
      "Hosted jobs require an agent checked into eve-bench or an explicit external source",
    );
  }
  const payload: Record<string, unknown> = {
    harness: request.harness,
    model: request.model,
    eve: request.eve,
    dataset: request.dataset ?? (request.cohort ? undefined : request.selection.lock.name),
    cohort: request.cohort,
    tasks: [...request.selection.tasks],
    attempts: request.attempts,
    concurrency: request.concurrency,
    nativeBuild: request.nativeBuild,
    reasoning: request.reasoning,
    job: request.job,
  };
  if (request.compaction) payload.compaction = request.compaction;
  if (agent) payload.agent = agent;
  return payload;
}

/** The agent under test an eve job's results record beside `harness: "eve"`; undefined for other harnesses. */
export function resolvedContender(
  harness: string,
  agentDir: string | undefined,
): string | undefined {
  if (harness !== "eve" || !agentDir) return undefined;
  return basename(agentDir);
}

/** Provisioning script sent verbatim to the Sandbox; kept as a real shell file next to this module. */
const CHECKOUT_AGENT_SOURCE_SCRIPT = new URL("./checkout-agent-source.sh", import.meta.url);
let checkoutAgentSourceScriptCache: Promise<string> | undefined;
function checkoutAgentSourceScript(): Promise<string> {
  checkoutAgentSourceScriptCache ??= readFile(CHECKOUT_AGENT_SOURCE_SCRIPT, "utf8");
  return checkoutAgentSourceScriptCache;
}

async function checkoutAgentSource(
  sandbox: SandboxHandle,
  source: SandboxAgentSource,
  timeoutMs: number,
): Promise<void> {
  const env: Record<string, string> = {
    EVE_BENCH_AGENT_URL: source.url,
    EVE_BENCH_AGENT_REVISION: source.revision,
    EVE_BENCH_AGENT_PATH: source.path,
  };
  if (source.token) env.EVE_BENCH_AGENT_TOKEN = source.token;
  await runChecked(sandbox, {
    cmd: "bash",
    args: ["-lc", await checkoutAgentSourceScript()],
    cwd: "/tmp",
    env,
    timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000),
  });
}

function validateAgentSource(source: SandboxAgentSource): void {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(source.repository)) {
    throw new Error("agent source repository must be owner/repository");
  }
  if (!/^[0-9a-f]{40}$/u.test(source.revision)) {
    throw new Error("agent source revision must be an immutable 40-character commit SHA");
  }
  validateSourcePath("agent", source.path);
  const url = new URL(source.url);
  if (url.protocol !== "https:") throw new Error("agent source URL must use HTTPS");
}

/**
 * Keeps the worker’s last non-empty output line on the trial for live status. Only one
 * line is retained, so output volume never accumulates; failures still read stderr() after exit.
 */
async function followOutput(
  command: SandboxCommand,
  trial: SandboxTrial,
  signal: AbortSignal,
): Promise<void> {
  if (!command.logs) return;
  let tail = "";
  let partialShown = false;
  try {
    for await (const chunk of command.logs({ signal })) {
      const text = tail + chunk.data;
      // Progress bars and spinners use bare carriage returns; treat them as line breaks.
      const lines = text.split(/\r\n|\n|\r/u);
      tail = lines.pop() ?? "";
      if (tail.length > MAX_STATUS_LINE * 4) tail = tail.slice(-MAX_STATUS_LINE);
      // Show a trailing partial line immediately; progress output often has no newline yet.
      // The previous chunk's partial line is replaced now that more of it has arrived.
      const recent = trial.lines ?? (trial.lines = []);
      if (partialShown) recent.pop();
      partialShown = false;
      const pending = [...lines, tail];
      for (const [index, line] of pending.entries()) {
        const clean = statusLine(line);
        if (!clean) continue;
        // Marker lines from the worker drive the displayed phase instead of the output tail.
        const marker = /^eve-bench-phase: (.+)$/u.exec(clean);
        if (marker && index < pending.length - 1) {
          setPhase(trial, marker[1]!);
          continue;
        }
        trial.line = clean;
        trial.lastOutputAt = new Date().toISOString();
        recent.push(clean);
        if (recent.length > MAX_STATUS_LINES) recent.shift();
        partialShown = index === pending.length - 1;
      }
    }
  } catch {
    // Streaming is best-effort; wait() and stderr() own success and failure semantics.
  }
}

export function statusLine(line: string): string {
  const clean = line
    // oxlint-disable-next-line no-control-regex
    .replaceAll(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replaceAll(/[\p{Cc}]/gu, " ")
    .trim();
  return clean.length > MAX_STATUS_LINE ? `${clean.slice(0, MAX_STATUS_LINE - 1)}…` : clean;
}

export function forwardedPreparationEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const key of ["CI", "GITHUB_ACTIONS"]) {
    const value = env[key];
    if (value) forwarded[key] = value;
  }
  return forwarded;
}

function forwardedModelEnv(env: Record<string, string | undefined>): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const key of ["AI_GATEWAY_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) {
    const value = env[key];
    if (value) forwarded[key] = value;
  }
  return forwarded;
}

/**
 * Absolute runner directory inside the Sandbox. Git sources are cloned to
 * `/vercel/<repository>` and the archive path extracts to the same place. Always
 * absolute: the Sandbox agent's session cwd differs between fresh (`/vercel`) and
 * snapshot-restored Sandboxes, so relative paths silently resolve differently.
 */
function repositoryDirectory(sourceUrl: string): string {
  const pathname = new URL(sourceUrl).pathname;
  const name = pathname
    .split("/")
    .filter(Boolean)
    .at(-1)
    ?.replace(/\.git$/u, "");
  if (!name) throw new Error(`Cannot derive repository directory from ${sourceUrl}`);
  return `/vercel/${name}`;
}

function validateSourcePath(label: string, path: string): void {
  if (!path || isAbsolute(path) || path.split(/[\\/]/u).includes("..")) {
    throw new Error(`${label} source path must stay within its repository`);
  }
}

function sandboxName(job: string): string {
  return `eve-bench-${createHash("sha256").update(job).digest("hex").slice(0, 24)}`;
}

function sandboxJobTag(job: string): string {
  return createHash("sha256").update(job).digest("hex").slice(0, 16);
}

function readPositiveInteger(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function readNonNegativeInteger(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error(`${name} must be a non-negative integer`);
  return parsed;
}

function shouldRetryUnmeasuredTrial(trial: JobResult["trials"][number]): boolean {
  if (isMeasured(trial)) return false;
  if (
    trial.agent.status === "skipped" &&
    trial.error?.includes("does not configure task MCP servers")
  ) {
    return false;
  }
  return true;
}

function resetTrialForRetry(trial: SandboxTrial): void {
  trial.sandbox = undefined;
  trial.command = undefined;
  trial.cleanup = undefined;
  trial.workerStarted = undefined;
  trial.diagnostics = undefined;
  trial.phase = undefined;
  trial.line = undefined;
  trial.lines = undefined;
  trial.phaseStartedAt = undefined;
  trial.lastOutputAt = undefined;
  trial.startedAt = undefined;
}

/**
 * Every trial sandbox prepares the harness independently; the declared settings must agree or
 * the job is not one measurement. Returns undefined when no trial recorded settings.
 */
function agreedHarnessSettings(results: readonly JobResult[]): HarnessSettings | undefined {
  const recorded = results
    .map((result) => result.provenance?.harnessSettings)
    .filter((settings) => settings !== undefined);
  if (recorded.length === 0) return undefined;
  const canonical = (settings: HarnessSettings) =>
    JSON.stringify(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)));
  const expected = canonical(recorded[0]!);
  for (const [index, result] of results.entries()) {
    const settings = result.provenance?.harnessSettings;
    if (!settings || canonical(settings) !== expected) {
      const trial = result.trials[0];
      throw new Error(
        `Sandbox trial ${trial?.task ?? index}#${trial?.attempt ?? "?"} recorded different harness settings than the first trial`,
      );
    }
  }
  return recorded[0];
}

function agreedSubjectEve(
  results: readonly JobResult[],
): NonNullable<JobResult["provenance"]>["subjectEve"] | undefined {
  const recorded = results
    .map((result) => result.provenance?.subjectEve)
    .filter((subject) => subject !== undefined);
  if (recorded.length === 0) return undefined;
  const canonical = (subject: NonNullable<NonNullable<JobResult["provenance"]>["subjectEve"]>) =>
    JSON.stringify([subject.spec, subject.sha256 ?? null]);
  const expected = canonical(recorded[0]!);
  for (const [index, result] of results.entries()) {
    const subject = result.provenance?.subjectEve;
    if (!subject || canonical(subject) !== expected) {
      const trial = result.trials[0];
      throw new Error(
        `Sandbox trial ${trial?.task ?? index}#${trial?.attempt ?? "?"} recorded different subject eve than the first trial`,
      );
    }
  }
  return recorded[0];
}

/**
 * A failing build prints its cause last, after warnings; keep both ends, short enough to survive
 * the job error's own `truncate`.
 */
export function commandStderrSummary(value: string): string {
  const compact = value.trim();
  return compact.length <= 1_500 ? compact : `${compact.slice(0, 300)} … ${compact.slice(-1_200)}`;
}

function truncate(value: string): string {
  const compact = value.trim();
  return compact.length <= 2_000 ? compact : `${compact.slice(0, 2_000)}…`;
}

/**
 * A long agent run outlives the single long-poll behind `wait()`: the connection is dropped after
 * roughly 15 minutes of silence and surfaces as "fetch failed", which used to lose the trial. Re-attach
 * to the still-running command by id and keep waiting until the sandbox lifetime is exhausted.
 */
async function waitResilient(
  sandbox: SandboxHandle,
  command: SandboxCommand,
  signal: AbortSignal,
  timeoutMs: number,
  reattachDelayMs: number,
): Promise<{ readonly exitCode: number; stderr(): Promise<string> }> {
  const deadline = Date.now() + timeoutMs + 60_000;
  let current = command;
  for (let attempt = 0; ; attempt++) {
    try {
      return await current.wait();
    } catch (error) {
      if (
        signal.aborted ||
        !sandbox.getCommand ||
        Date.now() > deadline ||
        !isTransportFailure(error)
      )
        throw error;
      await new Promise((resolveWait) =>
        setTimeout(resolveWait, Math.min(30_000, reattachDelayMs * 2 ** Math.min(attempt, 3))),
      );
      current = await sandbox.getCommand(command.cmdId);
      if (current.exitCode !== null)
        return { exitCode: current.exitCode, stderr: () => current.stderr() };
    }
  }
}

function isTransportFailure(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.message} ${(error.cause as Error | undefined)?.message ?? ""}`
      : String(error);
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|UND_ERR|terminated|network/iu.test(
    message,
  );
}

/** The SDK surfaces a 429 as an APIError with `response.status`, after its own sub-second retries. */
function isRateLimited(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | undefined)?.response?.status;
  if (status === 429) return true;
  return /Status code 429\b|rate limit exceeded/iu.test(
    error instanceof Error ? error.message : String(error),
  );
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveDelay) => {
    if (signal.aborted) return resolveDelay();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolveDelay();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function setPhase(target: { phase?: string; phaseStartedAt?: string }, phase: string): string {
  target.phase = phase;
  target.phaseStartedAt = new Date().toISOString();
  return phase;
}

function clearPhase(target: { phase?: string; phaseStartedAt?: string }): void {
  target.phase = undefined;
  target.phaseStartedAt = undefined;
}
