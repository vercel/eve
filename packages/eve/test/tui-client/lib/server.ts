import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { theme } from "./theme.ts";

const DEFAULT_PORT = 3000;
const HEALTH_POLL_INTERVAL_MS = 250;
const HEALTH_TIMEOUT_MS = 60_000;
const FORCE_KILL_GRACE_MS = 2_000;
const TERMINATE_GRACE_MS = 5_000;
const BUILD_LOCK_POLL_MS = 250;
const BUILD_LOCK_TIMEOUT_MS = 120_000;
const BUILD_LOCK_EMPTY_GRACE_MS = 5_000;
const PROC_ROOT = "/proc";

const BUILD_STATE_DIR = process.env.EVE_TUI_BUILD_STATE_DIR;

export type AgentServerMode = "built" | "dev";

export interface AgentServerHandle {
  readonly baseUrl: string;
  stop(): Promise<void>;
}

export interface PnpmCommand {
  readonly args: readonly string[];
  readonly label: string;
}

export interface AgentServerCommandPlan {
  readonly build?: PnpmCommand;
  readonly start: PnpmCommand;
}

export async function startAgentServer(input: {
  readonly appName: string;
  readonly mode?: AgentServerMode;
  readonly port?: number;
  readonly startEnv?: NodeJS.ProcessEnv;
}): Promise<AgentServerHandle> {
  const plan = createAgentServerCommandPlan(input);
  const mode = input.mode ?? "built";
  const port = input.port ?? DEFAULT_PORT;
  const baseUrl = `http://localhost:${port}`;

  if (plan.build !== undefined) {
    if (await claimBuild(input.appName)) {
      console.log(theme.muted(`[tui] building "${input.appName}" before smoke run ...`));
      try {
        await runPnpmCommand({ ...plan.build, env: process.env });
        await recordBuild(input.appName);
      } finally {
        await releaseBuild(input.appName);
      }
    } else {
      console.log(theme.muted(`[tui] reusing the "${input.appName}" build from this run ...`));
    }
  }

  console.log(theme.muted(`[tui] starting "${input.appName}" ${mode} server on ${baseUrl} ...`));

  const serverEnv = { ...(input.startEnv ?? process.env), EVE_DEV: "1" };

  const child = spawnServerProcess({
    args: plan.start.args,
    env: serverEnv,
  });

  let suppressOutput = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (!suppressOutput) process.stdout.write(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (!suppressOutput) process.stderr.write(chunk);
  });

  child.on("error", (error) => {
    console.error(theme.danger("[tui] failed to spawn agent server:"), error);
  });

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    suppressOutput = true;
    await terminate(child, exited);
  };

  try {
    await waitForAgentServer({
      appName: input.appName,
      baseUrl,
      child,
    });
  } catch (error) {
    await stop();
    throw error;
  }

  console.log(theme.muted(`[tui] "${input.appName}" ${mode} server is ready.`));
  return { baseUrl, stop };
}

export function createAgentServerCommandPlan(input: {
  readonly appName: string;
  readonly mode?: AgentServerMode;
  readonly port?: number;
}): AgentServerCommandPlan {
  const mode = input.mode ?? "built";
  const port = input.port ?? DEFAULT_PORT;

  if (mode === "dev") {
    return {
      start: {
        args: ["--filter", input.appName, "run", "dev", "--no-ui", "--port", String(port)],
        label: `start ${input.appName}`,
      },
    };
  }

  return {
    build: {
      args: ["--filter", input.appName, "run", "build"],
      label: `build ${input.appName}`,
    },
    start: {
      args: [
        "--filter",
        input.appName,
        "exec",
        "eve",
        "start",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      label: `start ${input.appName}`,
    },
  };
}

function spawnServerProcess(input: {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}): ChildProcess {
  return spawn("pnpm", input.args, {
    env: input.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
}

async function claimBuild(appName: string): Promise<boolean> {
  if (BUILD_STATE_DIR === undefined) return true;

  await mkdir(BUILD_STATE_DIR, { recursive: true });
  const lockPath = buildLockPath(appName);
  const deadline = Date.now() + BUILD_LOCK_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (await exists(join(BUILD_STATE_DIR, appName))) return false;
    try {
      await writeFile(lockPath, String(process.pid), { flag: "wx" });
      if (await exists(join(BUILD_STATE_DIR, appName))) {
        await releaseBuild(appName);
        return false;
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    if (await reclaimStaleBuildLock(lockPath)) continue;
    await sleep(BUILD_LOCK_POLL_MS);
  }

  const ownerPid = await readBuildLockPid(lockPath);
  const owner = ownerPid === undefined ? "an unknown process" : `pid ${ownerPid}`;
  throw new Error(
    `Timed out after ${BUILD_LOCK_TIMEOUT_MS / 1000}s waiting for "${appName}" build lock held by ${owner}.`,
  );
}

async function reclaimStaleBuildLock(lockPath: string): Promise<boolean> {
  const ownerPid = await readBuildLockPid(lockPath);
  if (ownerPid !== undefined) {
    if (isPidAlive(ownerPid)) return false;
    await rm(lockPath, { force: true, recursive: true });
    return true;
  }

  try {
    const info = await stat(lockPath);
    if (Date.now() - info.mtimeMs >= BUILD_LOCK_EMPTY_GRACE_MS) {
      await rm(lockPath, { force: true, recursive: true });
      return true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
  }

  return false;
}

async function readBuildLockPid(lockPath: string): Promise<number | undefined> {
  try {
    const content = (await readFile(lockPath, "utf8")).trim();
    if (!/^\d+$/u.test(content)) return undefined;
    const pid = Number(content);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function releaseBuild(appName: string): Promise<void> {
  if (BUILD_STATE_DIR === undefined) return;

  await rm(buildLockPath(appName), { force: true, recursive: true });
}

function buildLockPath(appName: string): string {
  return join(BUILD_STATE_DIR!, `${appName}.lock`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function recordBuild(appName: string): Promise<void> {
  if (BUILD_STATE_DIR === undefined) return;

  await mkdir(BUILD_STATE_DIR, { recursive: true });
  await writeFile(join(BUILD_STATE_DIR, appName), "");
}

async function runPnpmCommand(input: {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly label: string;
}): Promise<void> {
  const child = spawn("pnpm", input.args, {
    env: input.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    process.stdout.write(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(chunk);
  });

  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      if (signal !== null) {
        reject(new Error(`pnpm ${input.label} exited due to signal ${signal}.`));
        return;
      }

      reject(new Error(`pnpm ${input.label} exited with code ${String(code)}.`));
    });
  });
}

async function waitForAgentServer(input: {
  readonly appName: string;
  readonly baseUrl: string;
  readonly child: ChildProcess;
}): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;

  while (Date.now() < deadline) {
    if (input.child.exitCode !== null) {
      throw new Error(
        `Agent server process exited (code=${input.child.exitCode}) before becoming healthy.`,
      );
    }

    const healthResponse = await fetch(`${input.baseUrl}/eve/v1/health`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => undefined);
    if (healthResponse?.ok) {
      const infoResponse = await fetch(`${input.baseUrl}/eve/v1/info`, {
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
      if (infoResponse?.ok) {
        const agentName = getAgentNameFromInfoPayload(await infoResponse.json());
        if (agentName === input.appName) return;
        if (agentName !== undefined) {
          throw new Error(
            `Expected smoke target ${JSON.stringify(input.appName)} at ${input.baseUrl}, but ${JSON.stringify(agentName)} is responding there.`,
          );
        }
        throw new Error(
          `Agent server ${JSON.stringify(input.appName)} returned an unrecognized identity payload from ${input.baseUrl}/eve/v1/info.`,
        );
      }
    }

    await sleep(HEALTH_POLL_INTERVAL_MS);
  }

  throw new Error(
    `Agent server ${JSON.stringify(input.appName)} did not become healthy with the expected identity within ${HEALTH_TIMEOUT_MS / 1000}s at ${input.baseUrl}.`,
  );
}

export function getAgentNameFromInfoPayload(payload: unknown): string | undefined {
  if (!isRecord(payload) || payload.kind !== "eve-agent-info" || payload.version !== 5) {
    return undefined;
  }

  const agent = payload.agent;
  return isRecord(agent) && typeof agent.name === "string" ? agent.name : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function terminate(child: ChildProcess, exited: Promise<void>): Promise<void> {
  if (child.pid === undefined) return;

  console.log(theme.muted("[tui] stopping agent server..."));
  killProcessGroup(child, "SIGTERM");
  await waitForTermination(child, exited, TERMINATE_GRACE_MS);

  if (!hasTerminated(child)) {
    console.warn(theme.warning("[tui] agent server did not exit on SIGTERM; sending SIGKILL."));
    killProcessGroup(child, "SIGKILL");
    await waitForTermination(child, exited, FORCE_KILL_GRACE_MS);

    if (!hasTerminated(child)) {
      console.warn(
        theme.warning("[tui] agent server still did not report exit after SIGKILL; detaching."),
      );
      child.unref();
    }
  }

  child.stdout?.destroy();
  child.stderr?.destroy();
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

function isProcessGroupAlive(child: ChildProcess): boolean {
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
  } catch {
    return false;
  }

  const live = groupHasLiveMember(child.pid);
  return live ?? true;
}

function groupHasLiveMember(pgid: number): boolean | undefined {
  let entries: string[];
  try {
    entries = readdirSync(PROC_ROOT);
  } catch {
    return undefined;
  }

  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;

    const stat = readProcStat(entry);
    if (stat === undefined || stat.pgid !== pgid) continue;
    if (stat.state !== "Z") return true;
  }
  return false;
}

function readProcStat(pid: string): { state: string; pgid: number } | undefined {
  let stat: string;
  try {
    stat = readFileSync(join(PROC_ROOT, pid, "stat"), "utf8");
  } catch {
    return undefined;
  }

  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  const pgid = Number(fields[2]);
  if (state === undefined || !Number.isInteger(pgid)) return undefined;

  return { state, pgid };
}

function hasTerminated(child: ChildProcess): boolean {
  const childExited = child.exitCode !== null || child.signalCode !== null;
  return childExited && !isProcessGroupAlive(child);
}

async function waitForTermination(
  child: ChildProcess,
  exited: Promise<void>,
  graceMs: number,
): Promise<void> {
  const deadline = Date.now() + graceMs;
  await Promise.race([exited, sleep(graceMs, undefined, { ref: false })]);
  while (!hasTerminated(child) && Date.now() < deadline) {
    await sleep(50);
  }
}
