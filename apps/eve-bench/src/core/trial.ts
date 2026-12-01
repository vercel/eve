import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  buildImage,
  composeProjectName,
  containerArch,
  createBoundedLog,
  pullImage,
  startCompose,
  startContainer,
  type Environment,
  type ProcessResult,
} from "./docker.ts";
import { isDirectory, readRegularFile } from "./fs.ts";
import { compact } from "./object.ts";
import type { Harness, HarnessBundle, HarnessRunContext } from "./harness.ts";
import type { StepResult, TrialResult } from "./result.ts";
import { readAgentTelemetry } from "./agent-result.ts";
import { collectTrialMeasurement } from "./measurement.ts";
import { canonicalToolCalls } from "./overhead.ts";
import type { ResolvedSubjectEve } from "./subject-eve.ts";
import { ARTIFACTS_DIR, type Task, type VerifierEnvironment } from "./task.ts";

export interface TrialInput {
  readonly task: Task;
  readonly attempt: number;
  readonly harness: Harness;
  readonly bundle: HarnessBundle;
  readonly model: string;
  readonly subjectEve?: ResolvedSubjectEve;
  /** Host env forwarded to the harness exec only (provider credentials). */
  readonly forwardEnv: Readonly<Record<string, string>>;
  readonly job: string;
  readonly dir: string;
  readonly signal: AbortSignal;
  /** Starts the trial's environment; defaults to the task's Docker container or Compose project. */
  readonly startEnvironment?: (input: TrialInput, log: Writable) => Promise<Environment>;
  /** Starts a separate verifier's container; defaults to its image, built from `tests/` or pulled. */
  readonly startVerifierEnvironment?: (
    input: TrialInput,
    spec: VerifierEnvironment,
    log: Writable,
  ) => Promise<Environment>;
}

const INSTALL_DIR = "/installed-agent";
const LOGS_DIR = "/logs";
const TESTS_DIR = "/tests";
const GRADERS_DIR = "/graders";
const TASK_SETUP_DIR = "/tmp/eve-task-setup";
const SUBJECT_EVE_DIR = "/tmp/eve-subject";
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SHARED_GRADERS_DIR = join(PACKAGE_ROOT, "graders");
const DEFAULT_PULL_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_REWARD_BYTES = 64 * 1024;
const MAX_FEEDBACK_BYTES = 256 * 1024;
const MAX_DOWNLOADED_LOG_BYTES = 32 * 1024 * 1024;

/** Trial phase names shown by live progress UIs; written to <dir>/phase for tailing. */
export const TRIAL_PHASES = [
  "pulling task image",
  "starting task container",
  "installing harness",
  "agent running",
  "verifying",
  "collecting results",
] as const;

export async function runTrial(input: TrialInput): Promise<TrialResult> {
  const { task, signal } = input;
  const startedAt = new Date().toISOString();
  await mkdir(input.dir, { recursive: true });
  const unsupported = unsupportedMcpServers(input.harness, task);
  if (unsupported) {
    return writeTrialResult(input.dir, {
      task: task.name,
      attempt: input.attempt,
      harness: input.harness.name,
      model: input.model,
      reward: null,
      agent: skipped(),
      verifier: skipped(),
      error: unsupported,
      startedAt,
      finishedAt: new Date().toISOString(),
      ...compact({ schemaVersion: task.schemaVersion }),
    });
  }
  const phase = (name: (typeof TRIAL_PHASES)[number]) =>
    writeFile(join(input.dir, "phase"), `${name}\n`).catch(() => undefined);
  const containerLog = createBoundedLog(join(input.dir, "container.log"));
  let environment: Environment | undefined;
  let setup: StepResult | undefined;
  let agent: StepResult = skipped();
  let verifier: StepResult = skipped();
  let reward: number | null = null;
  let feedback: string | undefined;
  let telemetry: Awaited<ReturnType<typeof readAgentTelemetry>> = {};
  let artifacts: { destination: string; ok: boolean }[] | undefined;
  let error: string | undefined;
  try {
    await phase("pulling task image");
    environment = input.startEnvironment
      ? await input.startEnvironment(input, containerLog)
      : await startEnvironment(input, containerLog, () => phase("starting task container"));
    await phase("installing harness");
    const workdir = await resolveWorkdir(environment);
    const bundleArch = input.bundle.arch;
    const arch = bundleArch ? await containerArch(environment) : undefined;
    await environment.exec(
      `mkdir -p ${INSTALL_DIR} ${LOGS_DIR}/agent ${LOGS_DIR}/verifier ${TESTS_DIR}${arch ? ` ${INSTALL_DIR}/arch` : ""}`,
      { timeoutMs: 30_000, signal },
    );
    await environment.upload(`${input.bundle.dir}/.`, INSTALL_DIR, signal);
    if (arch && bundleArch) {
      await environment.upload(`${bundleArch[arch]}/.`, `${INSTALL_DIR}/arch`, signal);
    }
    for (const path of input.harness.stage?.({ taskDir: task.dir }) ?? []) {
      await environment.upload(path, INSTALL_DIR, signal);
    }
    const instructionPath = join(input.dir, "instruction.md");
    await writeFile(instructionPath, task.instruction);
    await environment.upload(instructionPath, `${INSTALL_DIR}/instruction.md`, signal);

    await runTaskSetup(environment, task, input.subjectEve, {
      cwd: workdir,
      signal,
      logPath: join(input.dir, "task-setup.log"),
    });

    const runContext = {
      model: input.model,
      installDir: INSTALL_DIR,
      instructionPath: `${INSTALL_DIR}/instruction.md`,
      taskWorkdir: workdir,
      logsDir: `${LOGS_DIR}/agent`,
      mcpServers: task.mcpServers,
      agentTimeoutMs: task.agentTimeoutMs,
    };
    const setupRun = await runHarnessSetup(environment, input.harness, runContext, {
      cwd: workdir,
      timeoutMs: task.buildTimeoutMs,
      signal,
      logPath: join(input.dir, "setup.log"),
    });
    setup = setupRun?.step;
    if (setupRun?.error) throw new Error(setupRun.error);
    await phase("agent running");
    agent = await step(() =>
      withBoundedLog(join(input.dir, "agent.log"), (log) =>
        environment!.exec(input.harness.command(runContext), {
          cwd: workdir,
          env: { ...input.forwardEnv, ...input.harness.env(runContext) },
          timeoutMs: task.agentTimeoutMs,
          signal,
          log,
        }),
      ),
    );

    await phase("verifying");
    await runCollectHooks(environment, task, {
      cwd: workdir,
      signal,
      logPath: join(input.dir, "collect.log"),
    });
    if (task.verifier.environment) {
      if (task.artifacts.length > 0)
        artifacts = await downloadArtifacts(environment, task, input.dir, signal, containerLog);
      verifier = await verifySeparately(input, task.verifier.environment, environment, {
        artifacts: artifacts ?? [],
        log: containerLog,
      });
    } else {
      if (task.artifacts.length > 0) {
        artifacts = await downloadArtifacts(environment, task, input.dir, signal, containerLog);
        if (artifacts.some((artifact) => artifact.ok)) {
          await uploadInto(environment, join(input.dir, "artifacts"), ARTIFACTS_DIR, signal);
        }
      }
      if (task.verifier.sharedGraders) {
        if (!(await isDirectory(SHARED_GRADERS_DIR))) {
          throw new Error(`Shared graders directory is missing: ${SHARED_GRADERS_DIR}`);
        }
        await uploadInto(environment, SHARED_GRADERS_DIR, GRADERS_DIR, signal);
      }
      await environment.upload(`${join(task.dir, "tests")}/.`, TESTS_DIR, signal);
      verifier = await runVerifier(environment, input, workdir);
      await downloadLogs(environment, "verifier", input.dir, containerLog);
    }
    await downloadLogs(environment, "agent", input.dir, containerLog);
    await phase("collecting results");
    reward = await readReward(join(input.dir, "verifier"));
    feedback = await readSafeRegularText(
      join(input.dir, "verifier"),
      "feedback.txt",
      MAX_FEEDBACK_BYTES,
    );
    telemetry = await readAgentTelemetry(join(input.dir, "agent", "result.json"));
    if (telemetry.overhead?.toolCalls) {
      const servers = task.mcpServers.map((server) => server.name);
      telemetry = {
        ...telemetry,
        overhead: {
          ...telemetry.overhead,
          toolCalls: canonicalToolCalls(telemetry.overhead.toolCalls, servers),
        },
      };
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    if (environment) await environment.remove();
    containerLog.end();
    await finished(containerLog);
  }
  return writeTrialResult(input.dir, {
    task: task.name,
    attempt: input.attempt,
    harness: input.harness.name,
    model: input.model,
    verifier,
    ...collectTrialMeasurement({ agent, reward, telemetry, forwardEnv: input.forwardEnv, error }),
    startedAt,
    finishedAt: new Date().toISOString(),
    ...compact({
      feedback: feedback ? feedback.trim() : undefined,
      setup,
      artifacts,
      schemaVersion: task.schemaVersion,
    }),
  });
}

async function writeTrialResult(dir: string, result: TrialResult): Promise<TrialResult> {
  await writeFile(join(dir, "trial.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

/**
 * Why a harness without MCP support cannot run a task that declares MCP servers; undefined when it
 * can. runTrial records that trial as a gap (agent skipped, no reward) instead of running it
 * without the servers and scoring the result as the harness's loss.
 */
export function unsupportedMcpServers(
  harness: Pick<Harness, "name" | "supportsMcpServers">,
  task: Pick<Task, "name" | "mcpServers">,
): string | undefined {
  if (harness.supportsMcpServers !== false || task.mcpServers.length === 0) return undefined;
  const servers = task.mcpServers.map((server) => server.name).join(", ");
  return (
    `Harness ${harness.name} does not configure task MCP servers, so task ${task.name} ` +
    `(mcp_servers: ${servers}) was not run and is not a measurement. Use a harness that configures them.`
  );
}

/**
 * Runs the task's optional `environment/setup.sh` inside the container before the harness starts,
 * staging `environment/`, an optional sibling `_shared/` directory, and the resolved subject `eve`
 * tarball without provider credentials. Any failure aborts the trial as an unmeasured gap.
 */
async function runTaskSetup(
  environment: Environment,
  task: Task,
  subjectEve: ResolvedSubjectEve | undefined,
  options: { readonly cwd: string; readonly signal: AbortSignal; readonly logPath: string },
): Promise<void> {
  if (!task.environment.setupScript) return;
  const stageSubject = task.environment.subjectEve === true ? subjectEve : undefined;
  const scriptRel = relative(task.environment.dockerfileDir, task.environment.setupScript)
    .split("\\")
    .join("/");
  const setupPrep = `rm -rf ${TASK_SETUP_DIR} && mkdir -p ${TASK_SETUP_DIR}${stageSubject?.tarballPath ? ` ${SUBJECT_EVE_DIR}` : ""}`;
  await environment.exec(setupPrep, { timeoutMs: 30_000, signal: options.signal });
  await environment.upload(`${task.environment.dockerfileDir}/.`, TASK_SETUP_DIR, options.signal);
  const sharedDir = join(dirname(task.dir), "_shared");
  if (await isDirectory(sharedDir)) {
    await uploadInto(environment, sharedDir, `${TASK_SETUP_DIR}/_shared`, options.signal);
  }
  if (stageSubject?.tarballPath) {
    await environment.upload(
      stageSubject.tarballPath,
      `${SUBJECT_EVE_DIR}/eve.tgz`,
      options.signal,
    );
  }
  const env: Record<string, string> = { ...task.environment.env };
  if (stageSubject) env.EVE_PACKAGE_SPEC = stageSubject.spec;
  const result = await withBoundedLog(options.logPath, (log) =>
    environment.exec(`bash ${TASK_SETUP_DIR}/${scriptRel}`, {
      cwd: options.cwd,
      env,
      timeoutMs: task.buildTimeoutMs,
      signal: options.signal,
      log,
    }),
  );
  await environment
    .exec(`rm -rf ${TASK_SETUP_DIR}`, { timeoutMs: 30_000, signal: options.signal })
    .catch(() => undefined);
  const error = setupError("Task setup", result, task.buildTimeoutMs, "task-setup.log");
  if (error) throw new Error(error);
}

function setupError(
  label: string,
  result: ProcessResult,
  timeoutMs: number,
  log: string,
): string | undefined {
  if (result.timedOut) return `${label} timed out after ${timeoutMs} ms (see ${log})`;
  if (result.aborted) return `${label} was cancelled`;
  if (result.exitCode !== 0) {
    return `${label} failed (exit code ${result.exitCode ?? "unknown"}; see ${log})`;
  }
  return undefined;
}

/**
 * Runs the harness's optional setup command and returns its step, or undefined when the harness
 * has none. `error` is set when it did not complete; runTrial then records the setup failure with
 * the agent skipped and no reward: a gap, never a harness loss.
 */
export async function runHarnessSetup(
  environment: Environment,
  harness: Harness,
  ctx: HarnessRunContext,
  options: {
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly logPath: string;
  },
): Promise<{ readonly step: StepResult; readonly error?: string } | undefined> {
  const command = harness.setupCommand?.(ctx);
  if (command === undefined) return undefined;
  const started = Date.now();
  const result = await withBoundedLog(options.logPath, (log) =>
    environment.exec(command, {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      log,
    }),
  );
  const step = stepResult(result, Date.now() - started);
  const error = setupError("Harness setup", result, options.timeoutMs, "setup.log");
  return error ? { step, error } : { step };
}

async function startEnvironment(
  input: TrialInput,
  log: Writable,
  onStart: () => Promise<void> = async () => {},
): Promise<Environment> {
  const { task, signal } = input;
  const composeFile = task.environment.composeFile;
  if (composeFile) {
    if (Object.keys(task.environment.env).length > 0) {
      throw new Error(
        `${task.name}: [environment.env] is supported only for single-container tasks`,
      );
    }
    const image = task.environment.dockerImage;
    if (image) await pullImage(image, { timeoutMs: pullTimeoutMs(), signal, log });
    await onStart();
    return startCompose(
      {
        project: composeProjectName(input.job, task.name, input.attempt),
        composeFile,
        overrideFile: join(input.dir, "compose.override.json"),
        buildContext: task.environment.dockerfileDir,
        job: input.job,
        task: task.name,
        serviceNames: task.mcpServers.map((server) => server.name),
        cpus: task.environment.cpus,
        memoryMb: task.environment.memoryMb,
        allowInternet: task.environment.allowInternet,
        networkMode: task.environment.networkMode,
        timeoutMs: task.buildTimeoutMs,
        ...compact({ image }),
      },
      signal,
      log,
    );
  }

  const image = await taskImage(task, task.environment, task.name, log, signal, async () =>
    createHash("sha256")
      .update(await readFile(join(task.environment.dockerfileDir, "Dockerfile")))
      .digest("hex"),
  );
  await onStart();
  return startContainer(
    {
      image,
      name: `eve-bench-${input.job}-${task.name}-${input.attempt}-${Date.now().toString(36)}`,
      job: input.job,
      task: task.name,
      cpus: task.environment.cpus,
      memoryMb: task.environment.memoryMb,
      network: task.environment.allowInternet && task.environment.networkMode !== "none",
      env: task.environment.env,
    },
    signal,
  );
}

/** Runs `[[verifier.collect]]` hooks in the agent's container; one that fails makes the trial a gap. */
async function runCollectHooks(
  environment: Environment,
  task: Task,
  options: { readonly cwd: string; readonly signal: AbortSignal; readonly logPath: string },
): Promise<void> {
  if (task.verifier.collect.length === 0) return;
  await withBoundedLog(options.logPath, async (log) => {
    for (const [index, hook] of task.verifier.collect.entries()) {
      const result = await environment.exec(hook.command, {
        cwd: options.cwd,
        timeoutMs: hook.timeoutMs,
        signal: options.signal,
        log,
      });
      if (result.timedOut || result.aborted || result.exitCode !== 0) {
        throw new Error(
          `verifier.collect[${index}] ${result.timedOut ? `timed out after ${hook.timeoutMs} ms` : `failed (exit code ${result.exitCode ?? "unknown"})`}; see collect.log`,
        );
      }
    }
  });
}

function runVerifier(
  environment: Environment,
  input: TrialInput,
  cwd: string,
): Promise<StepResult> {
  return step(() =>
    withBoundedLog(join(input.dir, "verifier.log"), (log) =>
      environment.exec(`bash ${TESTS_DIR}/test.sh`, {
        cwd,
        env: input.task.verifierEnv,
        timeoutMs: input.task.verifierTimeoutMs,
        signal: input.signal,
        log,
      }),
    ),
  );
}

/**
 * Grades in a fresh verifier container, as Harbor's separate mode: the agent's container is
 * never graded in place, and the verifier sees only the collected artifacts at their original
 * paths, including the whole `/logs/artifacts` directory.
 */
async function verifySeparately(
  input: TrialInput,
  spec: VerifierEnvironment,
  agentEnvironment: Environment,
  options: {
    readonly artifacts: readonly { destination: string; ok: boolean }[];
    readonly log: Writable;
  },
): Promise<StepResult> {
  const { task, signal } = input;
  const hostArtifacts = join(input.dir, "artifacts");
  const convention = join(hostArtifacts, ARTIFACTS_DIR.slice(1));
  await mkdir(dirname(convention), { recursive: true });
  const hasConvention = await agentEnvironment.download(ARTIFACTS_DIR, dirname(convention), signal);

  const container = await (input.startVerifierEnvironment ?? startVerifierContainer)(
    input,
    spec,
    options.log,
  );
  try {
    await container.exec(
      `rm -rf ${LOGS_DIR}/verifier && mkdir -p ${LOGS_DIR}/verifier ${ARTIFACTS_DIR}`,
      { timeoutMs: 30_000, signal },
    );
    if (hasConvention) await container.upload(`${convention}/.`, ARTIFACTS_DIR, signal);
    for (const [index, artifact] of task.artifacts.entries()) {
      if (!options.artifacts[index]?.ok) continue;
      const hostPath = join(hostArtifacts, artifact.destination);
      const isDirectory = (await stat(hostPath)).isDirectory();
      const target = isDirectory ? artifact.source : dirname(artifact.source);
      await container.exec(`mkdir -p ${JSON.stringify(target)}`, { timeoutMs: 30_000, signal });
      await container.upload(isDirectory ? `${hostPath}/.` : hostPath, artifact.source, signal);
    }
    if (spec.dockerImage) await uploadInto(container, join(task.dir, "tests"), TESTS_DIR, signal);
    const result = await runVerifier(container, input, await resolveWorkdir(container));
    if (!(await container.download(`${LOGS_DIR}/verifier`, input.dir))) {
      options.log.write(
        `[eve-bench] could not download ${LOGS_DIR}/verifier from the verifier container\n`,
      );
    }
    return result;
  } finally {
    await container.remove();
  }
}

async function startVerifierContainer(
  input: TrialInput,
  spec: VerifierEnvironment,
  log: Writable,
): Promise<Environment> {
  const { task, signal } = input;
  const image = await taskImage(task, spec, `${task.name}-verifier`, log, signal, async () => {
    const hash = createHash("sha256");
    const entries = await readdir(spec.dockerfileDir, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    for (const file of files.sort()) {
      hash
        .update(`${file.slice(spec.dockerfileDir.length)}\0`)
        .update(await readFile(file))
        .update("\0");
    }
    return hash.digest("hex");
  });
  return startContainer(
    {
      image,
      name: `eve-bench-${input.job}-${task.name}-${input.attempt}-verifier-${Date.now().toString(36)}`,
      job: input.job,
      task: task.name,
      cpus: spec.cpus,
      memoryMb: spec.memoryMb,
      network: spec.network,
    },
    signal,
  );
}

/** Pulls a named image, or builds `dockerfileDir` under a tag keyed by its content hash. */
async function taskImage(
  task: Task,
  spec: { readonly dockerImage?: string; readonly dockerfileDir: string },
  name: string,
  log: Writable,
  signal: AbortSignal,
  contentHash: () => Promise<string>,
): Promise<string> {
  if (spec.dockerImage) {
    await pullImage(spec.dockerImage, { timeoutMs: pullTimeoutMs(), signal, log });
    return spec.dockerImage;
  }
  const tag = `eve-bench/${name}:${(await contentHash()).slice(0, 12)}`;
  await buildImage(tag, spec.dockerfileDir, { timeoutMs: task.buildTimeoutMs, signal, log });
  return tag;
}

async function downloadArtifacts(
  environment: Environment,
  task: Task,
  trialDir: string,
  signal: AbortSignal,
  log: Writable,
): Promise<{ destination: string; ok: boolean }[]> {
  const results: { destination: string; ok: boolean }[] = [];
  for (const artifact of task.artifacts) {
    const hostPath = join(trialDir, "artifacts", artifact.destination);
    await mkdir(dirname(hostPath), { recursive: true });
    const ok = await environment.download(
      artifact.source,
      hostPath,
      signal,
      artifact.service ?? "main",
    );
    results.push({ destination: artifact.destination, ok });
    if (!ok) log.write(`[eve-bench] could not download artifact ${artifact.destination}\n`);
  }
  return results;
}

async function uploadInto(
  environment: Environment,
  hostDir: string,
  containerDir: string,
  signal: AbortSignal,
): Promise<void> {
  await environment.exec(`mkdir -p ${containerDir}`, { timeoutMs: 30_000, signal });
  await environment.upload(`${hostDir}/.`, containerDir, signal);
}

async function downloadLogs(
  environment: Environment,
  name: "agent" | "verifier",
  trialDir: string,
  log: Writable,
): Promise<void> {
  if (await environment.download(`${LOGS_DIR}/${name}`, trialDir)) {
    await sanitizeDownloadedDir(join(trialDir, name), MAX_DOWNLOADED_LOG_BYTES, log);
  } else {
    log.write(`[eve-bench] could not download ${LOGS_DIR}/${name}\n`);
  }
}

async function withBoundedLog<T>(path: string, run: (log: Writable) => Promise<T>): Promise<T> {
  const log = createBoundedLog(path);
  try {
    return await run(log);
  } finally {
    log.end();
    await finished(log);
  }
}

function pullTimeoutMs(): number {
  const configured = Number(process.env.EVE_BENCH_PULL_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_PULL_TIMEOUT_MS;
}

async function resolveWorkdir(environment: Environment): Promise<string> {
  const result = await environment.exec("pwd", { timeoutMs: 10_000 });
  const workdir = result.stdout.trim();
  if (result.exitCode !== 0 || workdir.length === 0) {
    throw new Error(`Could not resolve the task working directory: ${result.stderr.trim()}`);
  }
  return workdir;
}

async function step(run: () => Promise<ProcessResult>): Promise<StepResult> {
  const started = Date.now();
  const result = await run();
  return stepResult(result, Date.now() - started);
}

function stepResult(result: ProcessResult, durationMs: number): StepResult {
  return {
    status: result.timedOut
      ? "timeout"
      : result.aborted || result.exitCode !== 0
        ? "failed"
        : "completed",
    exitCode: result.exitCode,
    durationMs,
  };
}

function skipped(): StepResult {
  return { status: "skipped", exitCode: null, durationMs: 0 };
}

/**
 * Strips symbolic links and special files from a container-downloaded directory and caps aggregate
 * regular-file bytes so untrusted container output cannot escape onto the host or exhaust disk/memory.
 */
async function sanitizeDownloadedDir(
  dir: string,
  maxTotalBytes: number,
  log: Writable,
): Promise<void> {
  const rootStat = await lstat(dir).catch(() => undefined);
  if (!rootStat) return;
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    log.write(`[eve-bench] rejected non-directory downloaded output at ${dir}\n`);
    return;
  }
  let totalBytes = 0;
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const target = join(current, entry.name);
      const entryStat = await lstat(target).catch(() => undefined);
      if (!entryStat) continue;
      if (entryStat.isSymbolicLink() || (!entryStat.isFile() && !entryStat.isDirectory())) {
        await unlink(target).catch(() =>
          rm(target, { recursive: true, force: true }).catch(() => undefined),
        );
        log.write(`[eve-bench] stripped unsafe downloaded entry ${entry.name}\n`);
        continue;
      }
      if (entryStat.isDirectory()) {
        await walk(target);
        continue;
      }
      if (totalBytes + entryStat.size > maxTotalBytes) {
        await unlink(target).catch(() => undefined);
        log.write(
          `[eve-bench] stripped oversized downloaded file ${entry.name} (${entryStat.size} bytes)\n`,
        );
        continue;
      }
      totalBytes += entryStat.size;
    }
  };
  await walk(dir);
}

/** Reads `dir/filename` without following symlinks on either; undefined when missing, special, or oversized. */
async function readSafeRegularText(
  dir: string,
  filename: string,
  maxBytes: number,
): Promise<string | undefined> {
  const dirStat = await lstat(dir).catch(() => undefined);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
  const bytes = await readRegularFile(join(dir, filename), maxBytes).catch(() => undefined);
  return bytes?.toString("utf8");
}

/**
 * The verifier's reward, as Harbor reads it: `reward.json` when present, else `reward.txt`.
 * A JSON object scores its `reward` key, or its only key; anything else records no reward.
 */
export async function readReward(verifierDir: string): Promise<number | null> {
  const json = await readSafeRegularText(verifierDir, "reward.json", MAX_REWARD_BYTES);
  if (json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed);
    const value =
      "reward" in parsed
        ? (parsed as { reward: unknown }).reward
        : entries.length === 1
          ? entries[0]![1]
          : undefined;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  const text = await readSafeRegularText(verifierDir, "reward.txt", MAX_REWARD_BYTES);
  if (text === undefined) return null;
  const value = Number(text.trim());
  return Number.isFinite(value) ? value : null;
}
