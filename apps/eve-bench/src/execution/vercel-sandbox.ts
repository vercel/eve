import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { isEveFamily } from "../core/harness-names.ts";
import { compact } from "../core/object.ts";
import { datasetIdentity, jobResult, type JobResult, type TrialResult } from "../core/result.ts";
import { drainQueue, scheduleTrials, Slots } from "../core/schedule.ts";
import { isRemoteEveSpec } from "../core/subject-eve.ts";
import { summarizeWorkerFailure } from "../core/worker-failure.ts";
import type { ActiveTrialStatus, FinishedTrialStatus, JobStatus } from "../jobs-registry.ts";
import { paths } from "../options.ts";
import { UnsupportedRemoteInputError, type JobBackend, type StartJobRequest } from "./backend.ts";
import { createRunnerArchive, runnerDependencyInstallArgs } from "./runner-archive.ts";

interface SandboxCommand {
  readonly cmdId: string;
  readonly exitCode: number | null;
  wait(): Promise<{ readonly exitCode: number; stderr(): Promise<string> }>;
  stderr(): Promise<string>;
  kill(): Promise<unknown>;
  logs?(options?: {
    readonly signal?: AbortSignal;
  }): AsyncIterable<{ readonly stream: "stdout" | "stderr"; readonly data: string }>;
}

interface SnapshotHandle {
  readonly snapshotId: string;
  delete(): Promise<void>;
}

interface CommandInput {
  readonly cmd: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly sudo?: boolean;
  readonly detached?: boolean;
  readonly timeoutMs?: number;
}

interface SandboxHandle {
  readonly fs: {
    writeFile(path: string, content: string | Buffer | Uint8Array): Promise<unknown>;
    readFile(path: string, encoding?: "utf8"): Promise<string | Uint8Array>;
  };
  readFileStream?(path: string): Promise<AsyncIterable<Uint8Array | string> | null>;
  snapshot(options?: { readonly expiration?: number }): Promise<SnapshotHandle>;
  runCommand(
    params: CommandInput,
  ): Promise<
    | SandboxCommand
    | { readonly exitCode: number; stderr(): Promise<string>; stdout?(): Promise<string> }
  >;
  delete(options?: { readonly deleteOrphanSnapshots?: boolean }): Promise<void>;
  update?(params: { readonly tags: Record<string, string> }): Promise<void>;
  getCommand?(cmdId: string): Promise<SandboxCommand>;
}

type GitSource = {
  readonly type: "git";
  readonly url: string;
  readonly depth: number;
  readonly revision: string;
};

interface CreateSandboxInput {
  readonly name: string;
  readonly source?:
    | { readonly type: "snapshot"; readonly snapshotId: string }
    | GitSource
    | (GitSource & { readonly username: string; readonly password: string });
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

export interface VercelSandboxBackendOptions {
  readonly sourceUrl?: string;
  readonly sourceRevision?: string;
  readonly sourceToken?: string;
  readonly runnerArchive?: { readonly checkout: string; readonly requireHead?: boolean };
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
  readonly reattachDelayMs?: number;
  readonly rateLimitRetryDelayMs?: number;
  /** Reuse a kept template snapshot; its recorded key must equal the key computed for this job's inputs. */
  readonly template?: { readonly snapshotId: string };
  /** Keep the job-created template snapshot and its stopped, tagged sandbox when the job ends. */
  readonly keepTemplate?: boolean;
  readonly lookupTemplate?: (snapshotId: string) => Promise<KeptTemplate | undefined>;
  /** Receives a tar.gz of each trial's job directory once its worker has run. Best-effort. */
  readonly trialArchiveSink?: (
    trial: { readonly harness: string; readonly task: string; readonly attempt: number },
    archive: Uint8Array,
  ) => Promise<TrialDiagnostics | void>;
  readonly env?: Record<string, string | undefined>;
  readonly createSandbox?: (input: CreateSandboxInput) => Promise<SandboxHandle>;
}

export interface TemplateInfo {
  readonly snapshotId: string;
  readonly key: string;
  readonly reused: boolean;
  readonly kept: boolean;
  /** Name of the stopped template sandbox that records the key; present when kept. */
  readonly sandbox?: string;
}

export interface KeptTemplate {
  readonly sandbox: string;
  readonly key: string | undefined;
}

type TrialDiagnostics = NonNullable<TrialResult["diagnostics"]>;
type Credentials = { teamId?: string; projectId?: string; token?: string };

interface SandboxJob {
  readonly job: string;
  readonly harness: string;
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

interface SandboxTrial {
  readonly task: string;
  readonly attempt: number;
  sandbox?: SandboxHandle;
  command?: SandboxCommand;
  cleanup?: Promise<void>;
  phase?: string;
  line?: string;
  lines?: string[];
  workerStarted?: boolean;
  diagnostics?: TrialDiagnostics;
  phaseStartedAt?: string;
  lastOutputAt?: string;
  startedAt?: string;
}

const MAX_TRIAL_ARCHIVE_BYTES = 64 * 1024 * 1024;
const TRIAL_ARCHIVE_PATH = "/tmp/eve-bench-trial.tgz";
const WORKER_STDERR_FILE = "worker-stderr.log";
const AGENT_SOURCE_ROOT = "/tmp/eve-bench-agent-source";
const TEMPLATE_KEY_TAG = "eve-bench-template-key";
const TEMPLATE_SNAPSHOT_TAG = "eve-bench-template-snapshot";
const TEMPLATE_KEY_INPUTS =
  "The key covers the runner revision, agent source, harness, eve, model, reasoning, task selection, vCPUs, and image; one of them differs.";
const MAX_STATUS_LINE = 200;
const MAX_STATUS_LINES = 5;
const DEFAULT_SOURCE_URL = "https://github.com/vercel-labs/eve-bench.git";
export const DEFAULT_IMAGE = "vercel/sandbox/universal:latest";
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;
/** vCPU quota ramps with sustained creation, so 429 bursts clear within minutes: back off up to 60s per retry. */
const RATE_LIMIT_RETRIES = 8;
const RATE_LIMIT_MAX_DELAY_MS = 60_000;
/** Minimum snapshot expiration the Sandbox API accepts (besides 0 = never). */
const SNAPSHOT_EXPIRATION_MS = 24 * 60 * 60 * 1000;
const DOCKER_READY_PROBE =
  "for attempt in $(seq 1 60); do docker info >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1";
export const DEFAULT_INSTALL_COMMAND = loadScript("./install-sandbox-docker.sh");
export const DEFAULT_BOOT_COMMAND = loadScript("./boot-sandbox.sh");
const CHECKOUT_AGENT_SOURCE_SCRIPT = loadScript("./checkout-agent-source.sh");
const PREPARATION_FIELDS = [
  "harness",
  "eve",
  "model",
  "reasoning",
  "agent",
  "dataset",
  "cohort",
  "tasks",
] as const;

/** The worker request fields prepare-harness.ts reads, so anything baked into a template is in its key. */
export type HarnessPreparationRequest = Readonly<
  Record<(typeof PREPARATION_FIELDS)[number], unknown>
>;

export function harnessPreparationRequest(
  workerRequest: Record<string, unknown>,
): HarnessPreparationRequest {
  return Object.fromEntries(
    PREPARATION_FIELDS.map((field) => [field, workerRequest[field]]),
  ) as HarnessPreparationRequest;
}

/** Identity of a prepared template: everything baked into the snapshot filesystem and its sizing. */
export function templateKey(input: {
  readonly runnerRevision: string;
  readonly agentSource?: Pick<SandboxAgentSource, "repository" | "revision" | "path">;
  readonly vcpus: number;
  readonly image: string;
  readonly preparation: HarnessPreparationRequest;
}): string {
  return sha256(
    JSON.stringify({
      runnerRevision: input.runnerRevision,
      repository: input.agentSource?.repository ?? null,
      revision: input.agentSource?.revision ?? null,
      path: input.agentSource?.path ?? null,
      vcpus: input.vcpus,
      image: input.image,
      preparation: input.preparation,
    }),
  );
}

/**
 * Runs each trial of a job in its own Vercel Sandbox restored from one prepared template snapshot.
 * Every trial sandbox runs the local backend (src/sandbox-worker.ts) for exactly one trial.
 */
export class VercelSandboxJobBackend implements JobBackend {
  readonly #jobs = new Map<string, SandboxJob>();
  readonly #config: ReturnType<typeof resolveConfig>;
  readonly #slots: Slots;
  readonly #archiveDownloads = new Slots(2);

  constructor(options: VercelSandboxBackendOptions = {}) {
    this.#config = resolveConfig(options);
    this.#slots = new Slots(options.maxActiveSandboxes);
  }

  async has(job: string): Promise<boolean> {
    return this.#jobs.has(job);
  }

  async start(request: StartJobRequest): Promise<void> {
    const { maxTrials, maxConcurrency } = this.#config;
    const workerRequest = this.#workerRequest(request);
    const trials = request.selection.tasks.length * request.attempts;
    if (
      !Number.isSafeInteger(request.attempts) ||
      request.attempts < 1 ||
      !inRange(trials, maxTrials)
    ) {
      throw new UnsupportedRemoteInputError(
        `Hosted jobs require 1–${maxTrials} trials; requested ${trials}`,
      );
    }
    if (!inRange(request.concurrency, maxConcurrency)) {
      throw new UnsupportedRemoteInputError(
        `Hosted concurrency must be an integer from 1 to ${maxConcurrency} active Sandboxes`,
      );
    }
    if (this.#jobs.has(request.job)) throw new Error(`job already exists: ${request.job}`);
    const agent = typeof workerRequest.agent === "string" ? workerRequest.agent : undefined;
    const entry: SandboxJob = {
      job: request.job,
      harness: request.harness,
      contender: resolvedContender(request.harness, agent),
      total: trials,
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
    const active = entry.controller.signal.aborted ? [] : [...entry.active];
    return compact({
      job,
      state: entry.state,
      done: entry.done,
      failed: entry.failed,
      finished: entry.finished.map((trial) => ({ harness: entry.harness, ...trial })),
      total: entry.total,
      running: active.map((trial) => `${trial.task}#${trial.attempt}`),
      harness: entry.harness,
      trials: active.map((trial) => activeTrialStatus(entry.harness, trial)),
      template: entry.templateInfo && {
        snapshotId: entry.templateInfo.snapshotId,
        reused: entry.templateInfo.reused,
      },
      phase: entry.phase || undefined,
      phaseStartedAt: entry.phase ? entry.phaseStartedAt : undefined,
      error: entry.error || undefined,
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

  #workerRequest(request: StartJobRequest): Record<string, unknown> {
    return remoteWorkerRequest(request, this.#config.sourceUrl, this.#config.agentSource);
  }

  #templateKey(workerRequest: Record<string, unknown>): string {
    const { sourceRevision, agentSource, vcpus, image } = this.#config;
    return templateKey({
      runnerRevision: sourceRevision,
      agentSource,
      vcpus,
      image,
      preparation: harnessPreparationRequest(workerRequest),
    });
  }

  async #create(input: CreateSandboxInput, signal: AbortSignal): Promise<SandboxHandle> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#config.createSandbox(input);
      } catch (error) {
        if (signal.aborted || attempt >= RATE_LIMIT_RETRIES || !isRateLimited(error)) throw error;
        const ceiling = Math.min(
          RATE_LIMIT_MAX_DELAY_MS,
          this.#config.rateLimitRetryDelayMs * 2 ** attempt,
        );
        await sleep(ceiling / 2 + Math.random() * (ceiling / 2), undefined, { signal }).catch(
          () => undefined,
        );
        if (signal.aborted) throw error;
      }
    }
  }

  #sandboxInput(name: string, tags: Record<string, string>): CreateSandboxInput {
    const { timeoutMs, vcpus, credentials } = this.#config;
    return {
      name: sandboxName(name),
      timeout: timeoutMs,
      resources: { vcpus },
      persistent: false,
      tags,
      ...credentials,
    };
  }

  async #disposeResources(entry: SandboxJob): Promise<void> {
    const { template, snapshot } = entry;
    entry.template = undefined;
    entry.snapshot = undefined;
    if (entry.templateInfo?.kept) return;
    await Promise.allSettled([
      template?.delete({ deleteOrphanSnapshots: false }),
      snapshot?.delete(),
    ]);
  }

  #dispose(trial: SandboxTrial): Promise<void> {
    const sandbox = trial.sandbox;
    if (!sandbox) return Promise.resolve();
    trial.cleanup ??= (async () => {
      await trial.command?.kill().catch(() => undefined);
      await sandbox.delete({ deleteOrphanSnapshots: false });
    })();
    return trial.cleanup;
  }

  async #run(
    entry: SandboxJob,
    request: StartJobRequest,
    workerRequest: Record<string, unknown>,
  ): Promise<void> {
    const { signal } = entry.controller;
    try {
      await this.#prepareTemplate(entry, workerRequest);
      if (signal.aborted) return;
      entry.state = "running";
      const queue: SandboxTrial[] = scheduleTrials(
        request.selection.tasks,
        request.attempts,
        this.#config.scheduleSeed ?? request.dataset ?? request.cohort ?? "eve-bench",
      ).map(({ task, attempt }) => ({ task, attempt }));
      const trials: TrialResult[] = [];
      const completed: JobResult[] = [];
      const record = (trial: TrialResult) => {
        trials.push(trial);
        entry.finished.push(finishedStatus(trial));
        entry.done++;
      };
      await drainQueue(
        queue,
        Math.min(request.concurrency, queue.length),
        signal,
        async (trial) => {
          if (!(await this.#slots.acquire(signal))) return false;
          trial.startedAt = new Date().toISOString();
          entry.active.add(trial);
          try {
            const result = await this.#runTrial(entry, trial, {
              ...workerRequest,
              tasks: [trial.task],
              attempts: 1,
              concurrency: 1,
            });
            if (result && !signal.aborted) {
              completed.push(result);
              record(compact({ ...result.trials[0]!, diagnostics: trial.diagnostics }));
            }
          } catch (error) {
            if (signal.aborted) return;
            const message = `${trial.phase ?? "trial cleanup"}: ${errorMessage(error)}`;
            if (!trial.workerStarted && entry.done === 0) {
              entry.error = truncate(`${trial.task}#${trial.attempt}: ${message}`);
              entry.controller.abort();
              await Promise.allSettled([...entry.active].map((active) => this.#dispose(active)));
            } else {
              record(incompleteTrial(request, entry.harness, trial, truncate(message)));
              entry.failed++;
            }
          } finally {
            entry.active.delete(trial);
            this.#slots.release();
          }
        },
      );
      if (signal.aborted && !entry.error) return;
      if (entry.error) throw new Error(entry.error);
      if (trials.length !== entry.total) throw new Error("Sandbox trial results are incomplete");
      entry.result = this.#jobResult(entry, request, trials, completed);
      entry.state = "completed";
    } catch (error) {
      if (entry.state !== "cancelled") {
        entry.state = "failed";
        entry.error = truncate(errorMessage(error));
      }
    } finally {
      await this.#disposeResources(entry);
    }
  }

  #jobResult(
    entry: SandboxJob,
    request: StartJobRequest,
    trials: TrialResult[],
    completed: readonly JobResult[],
  ): JobResult {
    const { sourceUrl, sourceRevision, agentSource, runProvenance, vcpus } = this.#config;
    const first = completed[0];
    return jobResult({
      job: request.job,
      dataset: first?.dataset ?? datasetIdentity(request.selection.lock),
      harness: first?.harness ?? entry.harness,
      contender: entry.contender,
      model: first?.model ?? request.model,
      trials,
      provenance: compact({
        harness: first?.provenance?.harness ?? {},
        verifiers: Object.assign({}, ...completed.map((result) => result.provenance?.verifiers)),
        execution: compact({
          attempts: request.attempts,
          concurrency: request.concurrency,
          nativeBuild: request.nativeBuild,
          topology: "sandbox-per-trial" as const,
          snapshot: true,
          vcpus,
          template: entry.templateInfo,
        }),
        runner: { repository: sourceUrl, revision: sourceRevision },
        harnessSettings: agreed(completed, "harness settings", (provenance) =>
          provenance?.harnessSettings
            ? JSON.stringify(
                Object.entries(provenance.harnessSettings).sort(([a], [b]) => a.localeCompare(b)),
              )
            : undefined,
        )?.harnessSettings,
        subjectEve: agreed(completed, "subject eve", (provenance) =>
          provenance?.subjectEve
            ? JSON.stringify([provenance.subjectEve.spec, provenance.subjectEve.sha256 ?? null])
            : undefined,
        )?.subjectEve,
        source: agentSource && {
          repository: agentSource.repository,
          revision: agentSource.revision,
          path: agentSource.path,
        },
        run: runProvenance,
      }),
    });
  }

  async #prepareTemplate(entry: SandboxJob, workerRequest: Record<string, unknown>): Promise<void> {
    const key = this.#templateKey(workerRequest);
    const reuse = this.#config.template;
    if (reuse) {
      const { snapshotId } = reuse;
      const kept = await this.#config.lookupTemplate(snapshotId);
      if (!kept?.key) {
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
      return;
    }
    entry.state = "provisioning";
    await this.#provisionTemplate(entry, key, workerRequest);
    if (!entry.snapshot) return;
    const { keepTemplate } = this.#config;
    entry.templateInfo = compact({
      snapshotId: entry.snapshot.snapshotId,
      key,
      reused: false,
      kept: keepTemplate,
      sandbox: keepTemplate ? entry.templateName : undefined,
    });
  }

  async #provisionTemplate(
    entry: SandboxJob,
    key: string,
    workerRequest: Record<string, unknown>,
  ): Promise<void> {
    const config = this.#config;
    const { signal } = entry.controller;
    const cwd = repositoryDirectory(config.sourceUrl);
    let phase = "archive runner source";
    const enter = (name: string) => {
      phase = name;
      entry.phase = name;
      entry.phaseStartedAt = new Date().toISOString();
    };
    entry.phase = phase;
    try {
      const runnerArchive = config.runnerArchive
        ? await createRunnerArchive(
            config.runnerArchive.checkout,
            config.sourceRevision,
            config.runnerArchive.requireHead ?? false,
          )
        : undefined;
      enter(runnerArchive ? "create template sandbox" : "create template sandbox and clone runner");
      const tags: Record<string, string> = { app: "eve-bench", job: sandboxJobTag(entry.job) };
      if (config.keepTemplate) tags[TEMPLATE_KEY_TAG] = key;
      const input = { ...this.#sandboxInput(`${entry.job}:template`, tags), image: config.image };
      const sandbox = await this.#create(
        runnerArchive ? input : { ...input, source: this.#gitSource() },
        signal,
      );
      entry.template = sandbox;
      entry.templateName = input.name;
      if (signal.aborted) {
        await sandbox.delete({ deleteOrphanSnapshots: true }).catch(() => undefined);
        entry.template = undefined;
        return;
      }
      const run = (command: CommandInput) => runChecked(sandbox, command);
      if (runnerArchive) {
        enter("upload and extract runner archive");
        await sandbox.fs.writeFile("/tmp/eve-bench-runner.tar.gz", runnerArchive);
        await run(
          bash(
            'set -euo pipefail; rm -rf "$RUNNER_DIR"; mkdir -p "$RUNNER_DIR"; tar -xzf /tmp/eve-bench-runner.tar.gz -C "$RUNNER_DIR"',
            { cwd: "/vercel", env: { RUNNER_DIR: cwd }, timeoutMs: this.#capped(2 * 60 * 1000) },
          ),
        );
      }
      enter("install docker");
      await run(
        bash(config.installCommand, { cwd, sudo: true, timeoutMs: this.#capped(10 * 60 * 1000) }),
      );
      enter("configure template boot");
      await run(bash(config.bootCommand, { cwd, sudo: true, timeoutMs: 60_000 }));
      enter("install runner dependencies");
      await run({
        cmd: "npm",
        args: await runnerDependencyInstallArgs(config.runnerArchive?.checkout),
        cwd,
        timeoutMs: this.#capped(10 * 60 * 1000),
      });
      const source = config.agentSource;
      if (source) {
        enter(`checkout agent source ${source.repository}@${source.revision.slice(0, 12)}`);
        await run(
          bash(CHECKOUT_AGENT_SOURCE_SCRIPT, {
            cwd: "/tmp",
            env: withToken(
              {
                EVE_BENCH_AGENT_URL: source.url,
                EVE_BENCH_AGENT_REVISION: source.revision,
                EVE_BENCH_AGENT_PATH: source.path,
              },
              "EVE_BENCH_AGENT_TOKEN",
              source.token,
            ),
            timeoutMs: this.#capped(10 * 60 * 1000),
          }),
        );
        enter(`prepare agent ${source.path} (install workspace dependencies and build)`);
        const skipBuild =
          typeof workerRequest.eve === "string" && /^\d+\.\d+\.\d+/u.test(workerRequest.eve);
        await run({
          cmd: "node",
          args: [
            "src/execution/prepare-agent.ts",
            AGENT_SOURCE_ROOT,
            ...(skipBuild ? ["--skip-build"] : []),
            source.path,
          ],
          cwd,
          env: pickEnv(config.env, ["CI", "GITHUB_ACTIONS"]),
          timeoutMs: this.#capped(15 * 60 * 1000),
        });
      }
      if (signal.aborted) return;
      enter("start template docker daemon");
      await this.#startDocker(sandbox, cwd, "Template Docker daemon");
      enter("prepare benchmark harness bundle");
      await sandbox.fs.writeFile(
        "/tmp/eve-bench-harness-request.json",
        `${JSON.stringify(harnessPreparationRequest(workerRequest))}\n`,
      );
      await run({
        cmd: "node",
        args: [
          "src/execution/prepare-harness.ts",
          "/tmp/eve-bench-harness-request.json",
          join(cwd, ".generated", "prepared-harness-bundle.json"),
        ],
        cwd,
        env: withToken(
          { ...pickEnv(config.env, ["CI", "GITHUB_ACTIONS"]), ...this.#workerEnv() },
          "EVE_BENCH_CALLER_SOURCE_TOKEN",
          source?.token,
        ),
        timeoutMs: this.#capped(20 * 60 * 1000),
      });
      if (signal.aborted) return;
      enter("snapshot prepared template");
      entry.snapshot = await sandbox.snapshot({ expiration: SNAPSHOT_EXPIRATION_MS });
      if (config.keepTemplate) {
        phase = "tag kept template sandbox";
        entry.phase = phase;
        if (!sandbox.update) throw new Error("sandbox handle cannot update tags");
        await sandbox.update({
          tags: { ...tags, [TEMPLATE_SNAPSHOT_TAG]: entry.snapshot.snapshotId },
        });
      } else {
        await sandbox.delete({ deleteOrphanSnapshots: false });
        entry.template = undefined;
      }
      entry.phase = undefined;
      entry.phaseStartedAt = undefined;
    } catch (error) {
      throw new Error(`${phase}: ${errorMessage(error)}`);
    }
  }

  async #runTrial(
    entry: SandboxJob,
    trial: SandboxTrial,
    workerRequest: Record<string, unknown>,
  ): Promise<JobResult | undefined> {
    const { signal } = entry.controller;
    const cwd = repositoryDirectory(this.#config.sourceUrl);
    const enter = (name: string) => {
      trial.phase = name;
      trial.phaseStartedAt = new Date().toISOString();
    };
    try {
      const snapshot = entry.snapshot;
      if (!snapshot) throw new Error("prepared template snapshot is unavailable");
      enter("create trial sandbox from snapshot");
      const sandbox = await this.#create(
        {
          ...this.#sandboxInput(`${entry.job}:${trial.task}:${trial.attempt}`, {
            app: "eve-bench",
            job: sandboxJobTag(entry.job),
          }),
          source: { type: "snapshot", snapshotId: snapshot.snapshotId },
        },
        signal,
      );
      trial.sandbox = sandbox;
      if (signal.aborted) return;
      enter("configure trial boot");
      await runChecked(
        sandbox,
        bash(this.#config.bootCommand, { cwd, sudo: true, timeoutMs: 60_000 }),
      );
      enter("start docker daemon");
      await this.#startDocker(sandbox, cwd, "Docker daemon");
      const preparedBundle = await readJson(
        sandbox,
        join(cwd, ".generated", "prepared-harness-bundle.json"),
      );
      await sandbox.fs.writeFile(
        "/tmp/eve-bench-request.json",
        `${JSON.stringify({ request: workerRequest, preparedBundle })}\n`,
      );
      if (signal.aborted) return;

      entry.state = "running";
      trial.workerStarted = true;
      enter("starting benchmark worker");
      const command = await sandbox.runCommand({
        cmd: "node",
        args: ["src/sandbox-worker.ts", "/tmp/eve-bench-request.json"],
        cwd,
        env: this.#workerEnv(),
        detached: true,
        timeoutMs: this.#config.timeoutMs,
      });
      if (!("wait" in command)) throw new Error("Benchmark worker did not start in detached mode");
      trial.command = command;
      if (signal.aborted) {
        await command.kill().catch(() => undefined);
        return;
      }
      const streaming = followOutput(command, trial, signal);
      const finished = await waitResilient(sandbox, command, signal, this.#config);
      await streaming;
      trial.command = undefined;
      if (signal.aborted) return;
      if (finished.exitCode !== 0) {
        const stderr = await finished.stderr();
        await this.#keepWorkerStderr(sandbox, entry, trial, stderr);
        throw new Error(
          `Sandbox benchmark worker exited ${finished.exitCode}: ${summarizeWorkerFailure(stderr)}`,
        );
      }
      const result = (await readJson(
        sandbox,
        join(cwd, ".generated", "jobs", entry.job, "result.json"),
      )) as JobResult;
      if (signal.aborted) return;
      const [returned, ...extra] = result.trials;
      if (
        result.job !== entry.job ||
        result.harness !== entry.harness ||
        result.contender !== entry.contender ||
        result.model !== workerRequest.model ||
        extra.length > 0 ||
        returned?.task !== trial.task ||
        returned.attempt !== 1
      ) {
        throw new Error("Sandbox result does not match its assigned trial");
      }
      return { ...result, trials: [{ ...returned, attempt: trial.attempt }] };
    } finally {
      if (
        trial.workerStarted &&
        trial.sandbox &&
        !signal.aborted &&
        this.#config.trialArchiveSink
      ) {
        trial.diagnostics = await this.#archiveTrial(trial.sandbox, entry, trial);
      }
      await this.#dispose(trial);
    }
  }

  #gitSource(): CreateSandboxInput["source"] {
    const { sourceUrl, sourceRevision, sourceToken } = this.#config;
    const source = { type: "git" as const, url: sourceUrl, depth: 1, revision: sourceRevision };
    return sourceToken ? { ...source, username: "x-access-token", password: sourceToken } : source;
  }

  #workerEnv(): Record<string, string> {
    const { env, agentSource } = this.#config;
    return {
      ...pickEnv(env, ["AI_GATEWAY_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]),
      ...(agentSource
        ? {
            EVE_BENCH_AGENT_SOURCE_ROOT: AGENT_SOURCE_ROOT,
            EVE_BENCH_AGENT_SOURCE_REVISION: agentSource.revision,
          }
        : {}),
    };
  }

  #capped(ms: number): number {
    return Math.min(this.#config.timeoutMs, ms);
  }

  async #startDocker(sandbox: SandboxHandle, cwd: string, label: string): Promise<void> {
    const daemon = await sandbox.runCommand({
      cmd: "dockerd",
      args: ["--host=unix:///var/run/docker.sock"],
      cwd,
      sudo: true,
      detached: true,
      timeoutMs: this.#config.timeoutMs,
    });
    if (!("wait" in daemon)) throw new Error(`${label} did not start in detached mode`);
    await runChecked(sandbox, bash(DOCKER_READY_PROBE, { cwd, timeoutMs: 65_000 }));
  }

  #trialDir(entry: SandboxJob, ...segments: string[]): string {
    return join(
      repositoryDirectory(this.#config.sourceUrl),
      ".generated",
      "jobs",
      entry.job,
      ...segments,
    );
  }

  /** The error carries a summary; the full worker stderr lands beside the archived trial logs. */
  async #keepWorkerStderr(
    sandbox: SandboxHandle,
    entry: SandboxJob,
    trial: SandboxTrial,
    stderr: string,
  ): Promise<void> {
    if (!this.#config.trialArchiveSink) return;
    const trialDir = this.#trialDir(entry, trial.task, "1");
    try {
      await runChecked(sandbox, { cmd: "mkdir", args: ["-p", trialDir], timeoutMs: 10_000 });
      await sandbox.fs.writeFile(join(trialDir, WORKER_STDERR_FILE), stderr);
    } catch {}
  }

  async #archiveTrial(
    sandbox: SandboxHandle,
    entry: SandboxJob,
    trial: SandboxTrial,
  ): Promise<TrialDiagnostics> {
    const sink = this.#config.trialArchiveSink!;
    const oversized = (bytes: number): TrialDiagnostics => ({
      archived: false,
      note: `trial archive skipped: ${bytes} bytes exceeds the ${MAX_TRIAL_ARCHIVE_BYTES}-byte limit`,
    });
    try {
      await runChecked(sandbox, {
        cmd: "tar",
        args: ["-czf", TRIAL_ARCHIVE_PATH, "-C", this.#trialDir(entry), trial.task],
        timeoutMs: 120_000,
      });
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
          return oversized(remoteSize);
        }
      }
      return await this.#archiveDownloads.run(async () => {
        const archive = await readSandboxFileBounded(
          sandbox,
          TRIAL_ARCHIVE_PATH,
          MAX_TRIAL_ARCHIVE_BYTES,
        );
        if (typeof archive === "number") return oversized(archive);
        const trialKey = { harness: entry.harness, task: trial.task, attempt: trial.attempt };
        return (await sink(trialKey, archive)) ?? { archived: true };
      });
    } catch (error) {
      return { archived: false, note: truncate(`trial archive failed: ${errorMessage(error)}`) };
    }
  }
}

function resolveConfig(options: VercelSandboxBackendOptions) {
  const env = process.env;
  const sourceRevision =
    options.sourceRevision ??
    env.EVE_BENCH_SANDBOX_SOURCE_REVISION ??
    env.VERCEL_GIT_COMMIT_SHA ??
    "";
  if (!isCommitSha(sourceRevision)) {
    throw new Error(
      "EVE_BENCH_SANDBOX_SOURCE_REVISION or VERCEL_GIT_COMMIT_SHA must be an immutable 40-character commit SHA",
    );
  }
  if (options.agentSource) validateAgentSource(options.agentSource);
  const credentials: Credentials = compact({
    teamId: (options.teamId ?? env.VERCEL_TEAM_ID) || undefined,
    projectId: (options.projectId ?? env.VERCEL_PROJECT_ID) || undefined,
    token: (options.token ?? env.VERCEL_TOKEN) || undefined,
  });
  return {
    sourceUrl: options.sourceUrl ?? env.EVE_BENCH_SANDBOX_SOURCE_URL ?? DEFAULT_SOURCE_URL,
    sourceRevision,
    sourceToken: options.sourceToken ?? env.EVE_BENCH_SANDBOX_SOURCE_TOKEN,
    runnerArchive: options.runnerArchive,
    agentSource: options.agentSource,
    runProvenance: options.runProvenance,
    credentials,
    image: options.image ?? env.EVE_BENCH_SANDBOX_IMAGE ?? DEFAULT_IMAGE,
    timeoutMs:
      options.timeoutMs ?? readPositiveInteger("EVE_BENCH_SANDBOX_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    vcpus: options.vcpus ?? readPositiveInteger("EVE_BENCH_SANDBOX_VCPUS", 4),
    installCommand:
      options.installCommand ??
      options.setupCommand ??
      env.EVE_BENCH_SANDBOX_INSTALL_COMMAND ??
      env.EVE_BENCH_SANDBOX_SETUP_COMMAND ??
      DEFAULT_INSTALL_COMMAND,
    bootCommand: options.bootCommand ?? env.EVE_BENCH_SANDBOX_BOOT_COMMAND ?? DEFAULT_BOOT_COMMAND,
    maxTrials: options.maxTrials ?? readPositiveInteger("EVE_BENCH_SANDBOX_MAX_TRIALS", 300),
    maxConcurrency:
      options.maxConcurrency ?? readPositiveInteger("EVE_BENCH_SANDBOX_MAX_CONCURRENCY", 16),
    scheduleSeed: options.scheduleSeed,
    reattachDelayMs: options.reattachDelayMs ?? 5_000,
    rateLimitRetryDelayMs: options.rateLimitRetryDelayMs ?? 5_000,
    env: options.env ?? env,
    createSandbox: options.createSandbox ?? createVercelSandbox,
    template: options.template,
    keepTemplate: options.keepTemplate ?? false,
    lookupTemplate:
      options.lookupTemplate ??
      ((snapshotId: string) => lookupKeptTemplate(snapshotId, credentials)),
    trialArchiveSink: options.trialArchiveSink,
  };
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
  const unsupportedAgent = new UnsupportedRemoteInputError(
    "Hosted jobs require an agent checked into eve-bench or an explicit external source",
  );
  let agent: string | undefined;
  if (agentSource) {
    agent = join(AGENT_SOURCE_ROOT, agentSource.path);
  } else if (request.agent) {
    const rel = relative(paths.packageRoot, request.agent);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw unsupportedAgent;
    agent = join(repositoryDirectory(sourceUrl), rel);
  } else if (isEveFamily(request.harness)) {
    throw unsupportedAgent;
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
  if (agent) payload.agent = agent;
  return payload;
}

/** The agent under test an eve job's results record beside `harness: "eve"`; undefined for other harnesses. */
export function resolvedContender(
  harness: string,
  agentDir: string | undefined,
): string | undefined {
  return harness === "eve" && agentDir ? basename(agentDir) : undefined;
}

/**
 * A failing build prints its cause last, after warnings; keep both ends, short enough to survive
 * the job error's own `truncate`.
 */
export function commandStderrSummary(value: string): string {
  const compact = value.trim();
  return compact.length <= 1_500 ? compact : `${compact.slice(0, 300)} … ${compact.slice(-1_200)}`;
}

function activeTrialStatus(harness: string, trial: SandboxTrial): ActiveTrialStatus {
  return compact({
    harness,
    task: trial.task,
    attempt: trial.attempt,
    phase: trial.phase ?? "queued",
    line: trial.line || undefined,
    lines: trial.lines?.length ? [...trial.lines] : undefined,
    startedAt: trial.startedAt,
    phaseStartedAt: trial.phaseStartedAt,
    lastOutputAt: trial.lastOutputAt,
  });
}

function finishedStatus(trial: TrialResult): FinishedTrialStatus {
  return compact({
    task: trial.task,
    attempt: trial.attempt,
    reward: trial.reward,
    agentStatus: trial.agent.status,
    durationMs: Math.max(0, Date.parse(trial.finishedAt) - Date.parse(trial.startedAt)),
    inputTokens: trial.usage?.inputTokens,
    outputTokens: trial.usage?.outputTokens,
    error: trial.error || undefined,
  });
}

function incompleteTrial(
  request: StartJobRequest,
  harness: string,
  trial: SandboxTrial,
  error: string,
): TrialResult {
  const finishedAt = new Date().toISOString();
  const startedAt = trial.startedAt ?? finishedAt;
  const workerStarted = trial.workerStarted === true;
  return compact({
    task: trial.task,
    attempt: trial.attempt,
    harness,
    model: request.model,
    reward: null,
    agent: {
      status: workerStarted ? ("failed" as const) : ("skipped" as const),
      exitCode: null,
      durationMs: workerStarted ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : 0,
    },
    verifier: { status: "skipped" as const, exitCode: null, durationMs: 0 },
    error,
    startedAt,
    finishedAt,
    diagnostics: trial.diagnostics,
  });
}

/**
 * Every trial sandbox prepares the harness independently, so a recorded field must agree across
 * trials or the job is not one measurement. Returns the first provenance recording it, if any.
 */
function agreed(
  results: readonly JobResult[],
  label: string,
  canonical: (provenance: JobResult["provenance"]) => string | undefined,
): JobResult["provenance"] {
  const first = results.find((result) => canonical(result.provenance) !== undefined);
  if (!first) return undefined;
  const expected = canonical(first.provenance);
  for (const [index, result] of results.entries()) {
    if (canonical(result.provenance) !== expected) {
      const trial = result.trials[0];
      throw new Error(
        `Sandbox trial ${trial?.task ?? index}#${trial?.attempt ?? "?"} recorded different ${label} than the first trial`,
      );
    }
  }
  return first.provenance;
}

/** Keeps the worker's recent output lines on the trial for live status; marker lines set its phase. */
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
      const lines = (tail + chunk.data).split(/\r\n|\n|\r/u);
      tail = lines.pop() ?? "";
      if (tail.length > MAX_STATUS_LINE * 4) tail = tail.slice(-MAX_STATUS_LINE);
      const recent = (trial.lines ??= []);
      if (partialShown) recent.pop();
      partialShown = false;
      const pending = [...lines, tail];
      for (const [index, line] of pending.entries()) {
        const clean = statusLine(line);
        if (!clean) continue;
        const marker = /^eve-bench-phase: (.+)$/u.exec(clean);
        const partial = index === pending.length - 1;
        if (marker && !partial) {
          trial.phase = marker[1]!;
          trial.phaseStartedAt = new Date().toISOString();
          continue;
        }
        trial.line = clean;
        trial.lastOutputAt = new Date().toISOString();
        recent.push(clean);
        if (recent.length > MAX_STATUS_LINES) recent.shift();
        partialShown = partial;
      }
    }
  } catch {}
}

function statusLine(line: string): string {
  const clean = line
    // oxlint-disable-next-line no-control-regex
    .replaceAll(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "")
    .replaceAll(/[\p{Cc}]/gu, " ")
    .trim();
  return clean.length > MAX_STATUS_LINE ? `${clean.slice(0, MAX_STATUS_LINE - 1)}…` : clean;
}

/**
 * The long-poll behind `wait()` drops after about 15 silent minutes ("fetch failed"); re-attach
 * to the still-running command by id until the sandbox lifetime is exhausted.
 */
async function waitResilient(
  sandbox: SandboxHandle,
  command: SandboxCommand,
  signal: AbortSignal,
  options: { readonly timeoutMs: number; readonly reattachDelayMs: number },
): Promise<{ readonly exitCode: number; stderr(): Promise<string> }> {
  const deadline = Date.now() + options.timeoutMs + 60_000;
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
      ) {
        throw error;
      }
      await sleep(Math.min(30_000, options.reattachDelayMs * 2 ** Math.min(attempt, 3)));
      current = await sandbox.getCommand(command.cmdId);
      const exitCode = current.exitCode;
      if (exitCode !== null) return { exitCode, stderr: () => current.stderr() };
    }
  }
}

async function readSandboxFileBounded(
  sandbox: SandboxHandle,
  path: string,
  maxBytes: number,
): Promise<Uint8Array | number> {
  if (!sandbox.readFileStream) {
    const read = await sandbox.fs.readFile(path);
    const bytes = typeof read === "string" ? Buffer.from(read, "binary") : read;
    return bytes.byteLength > maxBytes ? bytes.byteLength : bytes;
  }
  const stream = await sandbox.readFileStream(path);
  if (!stream) throw new Error(`sandbox archive ${path} is missing`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream) {
    const chunk = typeof raw === "string" ? Buffer.from(raw, "binary") : Buffer.from(raw);
    total += chunk.byteLength;
    if (total > maxBytes) return total;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(sandbox: SandboxHandle, path: string): Promise<unknown> {
  const raw = await sandbox.fs.readFile(path, "utf8");
  return JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
}

async function runChecked(sandbox: SandboxHandle, input: CommandInput): Promise<void> {
  const result = await sandbox.runCommand(input);
  if (result.exitCode !== 0) {
    throw new Error(
      `${input.cmd} exited ${result.exitCode}: ${commandStderrSummary(await result.stderr())}`,
    );
  }
}

function bash(script: string, options: Omit<CommandInput, "cmd" | "args">): CommandInput {
  return { cmd: "bash", args: ["-lc", script], ...options };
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
  credentials: Credentials,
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

function validateAgentSource(source: SandboxAgentSource): void {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(source.repository)) {
    throw new Error("agent source repository must be owner/repository");
  }
  if (!isCommitSha(source.revision)) {
    throw new Error("agent source revision must be an immutable 40-character commit SHA");
  }
  if (!source.path || isAbsolute(source.path) || source.path.split(/[\\/]/u).includes("..")) {
    throw new Error("agent source path must stay within its repository");
  }
  if (new URL(source.url).protocol !== "https:") throw new Error("agent source URL must use HTTPS");
}

/**
 * Absolute runner directory inside the Sandbox (`/vercel/<repository>`), where the git clone and
 * the archive extraction both land. Relative paths resolve differently in restored Sandboxes.
 */
function repositoryDirectory(sourceUrl: string): string {
  const name = new URL(sourceUrl).pathname
    .split("/")
    .filter(Boolean)
    .at(-1)
    ?.replace(/\.git$/u, "");
  if (!name) throw new Error(`Cannot derive repository directory from ${sourceUrl}`);
  return `/vercel/${name}`;
}

function sandboxName(job: string): string {
  return `eve-bench-${sha256(job).slice(0, 24)}`;
}

function sandboxJobTag(job: string): string {
  return sha256(job).slice(0, 16);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/u.test(value);
}

function inRange(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function readPositiveInteger(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0)
    throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function withToken(
  env: Record<string, string>,
  key: string,
  token: string | undefined,
): Record<string, string> {
  if (token) env[key] = token;
  return env;
}

function pickEnv(
  env: Record<string, string | undefined>,
  keys: readonly string[],
): Record<string, string> {
  return Object.fromEntries(keys.flatMap((key) => (env[key] ? [[key, env[key]]] : [])));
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
  return status === 429 || /Status code 429\b|rate limit exceeded/iu.test(errorMessage(error));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string): string {
  const compact = value.trim();
  return compact.length <= 2_000 ? compact : `${compact.slice(0, 2_000)}…`;
}

function loadScript(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}
