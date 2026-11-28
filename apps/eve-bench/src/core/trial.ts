import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";

import {
  buildImage,
  composeProjectName,
  ComposeEnvironment,
  Container,
  containerArch,
  createBoundedLog,
  pullImage,
  type Environment,
  type ProcessResult,
} from "./docker.ts";
import type { Harness, HarnessBundle, HarnessRunContext } from "./harness.ts";
import type { StepResult, TrialResult } from "./result.ts";
import { readAgentTelemetry } from "./agent-result.ts";
import { collectTrialMeasurement } from "./measurement.ts";
import { canonicalToolCalls } from "./overhead.ts";
import { ARTIFACTS_DIR, type Task, type VerifierEnvironment } from "./task.ts";

export interface TrialInput {
  readonly task: Task;
  readonly attempt: number;
  readonly harness: Harness;
  readonly bundle: HarnessBundle;
  readonly model: string;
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
const DEFAULT_PULL_TIMEOUT_MS = 30 * 60 * 1000;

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
    // Refused before any image, container, or upload: the harness would run without the servers.
    const skippedResult: { -readonly [K in keyof TrialResult]: TrialResult[K] } = {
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
    };
    if (task.schemaVersion) skippedResult.schemaVersion = task.schemaVersion;
    return writeTrialResult(input.dir, skippedResult);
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
      // Service artifacts are collected before grading and copied to /logs/artifacts, so graders
      // can use a sidecar's own record (such as a fixture call log), which does not depend on how
      // the agent under test reached the sidecar.
      if (task.artifacts.length > 0) {
        artifacts = await downloadArtifacts(environment, task, input.dir, signal, containerLog);
        if (artifacts.some((artifact) => artifact.ok)) {
          await environment.exec(`mkdir -p ${ARTIFACTS_DIR}`, { timeoutMs: 30_000, signal });
          await environment.upload(`${join(input.dir, "artifacts")}/.`, ARTIFACTS_DIR, signal);
        }
      }
      await environment.upload(`${join(task.dir, "tests")}/.`, TESTS_DIR, signal);
      verifier = await runVerifier(environment, input, workdir);
      if (!(await environment.download(`${LOGS_DIR}/verifier`, input.dir))) {
        containerLog.write(`[eve-bench] could not download ${LOGS_DIR}/verifier\n`);
      }
    }
    if (!(await environment.download(`${LOGS_DIR}/agent`, input.dir))) {
      containerLog.write(`[eve-bench] could not download ${LOGS_DIR}/agent\n`);
    }
    await phase("collecting results");
    reward = await readReward(join(input.dir, "verifier"));
    feedback = await readFile(join(input.dir, "verifier", "feedback.txt"), "utf8").catch(
      (error) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    telemetry = await readAgentTelemetry(join(input.dir, "agent", "result.json"));
    // Each harness spells task MCP tools its own way; the task's server names map them to one name.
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
  const result: { -readonly [K in keyof TrialResult]: TrialResult[K] } = {
    task: task.name,
    attempt: input.attempt,
    harness: input.harness.name,
    model: input.model,
    verifier,
    // Carries the agent step, which records a harness-reported failure or deadline stop.
    ...collectTrialMeasurement({ agent, reward, telemetry, forwardEnv: input.forwardEnv, error }),
    startedAt,
    finishedAt: new Date().toISOString(),
  };
  if (feedback) result.feedback = feedback.trim();
  if (setup) result.setup = setup;
  if (artifacts) result.artifacts = artifacts;
  if (task.schemaVersion) result.schemaVersion = task.schemaVersion;
  return writeTrialResult(input.dir, result);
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
  if (result.timedOut)
    return { step, error: `Harness setup timed out after ${options.timeoutMs} ms (see setup.log)` };
  if (result.aborted) return { step, error: "Harness setup was cancelled" };
  if (result.exitCode !== 0) {
    return {
      step,
      error: `Harness setup failed (exit code ${result.exitCode ?? "unknown"}; see setup.log)`,
    };
  }
  return { step };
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
    const composeOptions: {
      -readonly [K in keyof Parameters<typeof ComposeEnvironment.start>[0]]: Parameters<
        typeof ComposeEnvironment.start
      >[0][K];
    } = {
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
    };
    if (image) composeOptions.image = image;
    return ComposeEnvironment.start(composeOptions, signal, log);
  }

  const image = await resolveSingleImage(task, log, signal);
  await onStart();
  return Container.start(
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
    // An image built from tests/ already owns /tests; a named image receives them.
    if (spec.dockerImage) {
      await container.exec(`mkdir -p ${TESTS_DIR}`, { timeoutMs: 30_000, signal });
      await container.upload(`${join(task.dir, "tests")}/.`, TESTS_DIR, signal);
    }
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
  const image = spec.dockerImage ?? (await buildVerifierImage(task, spec, log, signal));
  if (spec.dockerImage)
    await pullImage(spec.dockerImage, { timeoutMs: pullTimeoutMs(), signal, log });
  return Container.start(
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

async function buildVerifierImage(
  task: Task,
  spec: VerifierEnvironment,
  log: Writable,
  signal: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  for (const file of (await readdir(spec.dockerfileDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()) {
    hash
      .update(`${file.slice(spec.dockerfileDir.length)}\0`)
      .update(await readFile(file))
      .update("\0");
  }
  const tag = `eve-bench/${task.name}-verifier:${hash.digest("hex").slice(0, 12)}`;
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

async function withBoundedLog<T>(path: string, run: (log: Writable) => Promise<T>): Promise<T> {
  const log = createBoundedLog(path);
  try {
    return await run(log);
  } finally {
    log.end();
    await finished(log);
  }
}

async function resolveSingleImage(task: Task, log: Writable, signal: AbortSignal): Promise<string> {
  if (task.environment.dockerImage) {
    await pullImage(task.environment.dockerImage, { timeoutMs: pullTimeoutMs(), signal, log });
    return task.environment.dockerImage;
  }
  const dockerfile = await readFile(join(task.environment.dockerfileDir, "Dockerfile"));
  const tag = `eve-bench/${task.name}:${createHash("sha256").update(dockerfile).digest("hex").slice(0, 12)}`;
  await buildImage(tag, task.environment.dockerfileDir, {
    timeoutMs: task.buildTimeoutMs,
    signal,
    log,
  });
  return tag;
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
 * The verifier's reward, as Harbor reads it: `reward.json` when present, else `reward.txt`.
 * A JSON object scores its `reward` key, or its only key; anything else records no reward.
 */
export async function readReward(verifierDir: string): Promise<number | null> {
  const json = await readFile(join(verifierDir, "reward.json"), "utf8").catch(() => undefined);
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
  try {
    const value = Number((await readFile(join(verifierDir, "reward.txt"), "utf8")).trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}
