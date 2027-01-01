import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { Writable } from "node:stream";

const CAPTURE_LIMIT_BYTES = 16 * 1024 * 1024;
const LOG_LIMIT_BYTES = 64 * 1024 * 1024;
const LOG_TRUNCATED_LINE = "[eve-bench] log truncated at 64 MiB\n";
const HOST_MEMORY_HEADROOM_MB = 1536;
const MIN_CONTAINER_MEMORY_MB = 512;

/**
 * Clamps a task's container memory limit below the host VM's physical RAM so runaway container
 * workloads hit the container cgroup OOM killer instead of OOM-killing dockerd or sandbox-worker.
 */
export function effectiveContainerMemoryMb(
  requestedMb: number | undefined,
  hostTotalBytes = totalmem(),
): number | undefined {
  if (requestedMb === undefined) return undefined;
  const hostMb = Math.floor(hostTotalBytes / (1024 * 1024));
  if (hostMb <= MIN_CONTAINER_MEMORY_MB) return requestedMb;
  const maxForContainer = Math.max(MIN_CONTAINER_MEMORY_MB, hostMb - HOST_MEMORY_HEADROOM_MB);
  return Math.min(requestedMb, maxForContainer);
}

export interface ProcessResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly log?: Writable;
}

export interface Environment {
  exec(command: string, options?: ExecOptions): Promise<ProcessResult>;
  upload(hostPath: string, containerPath: string, signal?: AbortSignal): Promise<void>;
  download(
    containerPath: string,
    hostPath: string,
    signal?: AbortSignal,
    service?: string,
  ): Promise<boolean>;
  remove(): Promise<void>;
}

export interface ContainerOptions {
  readonly image: string;
  readonly name: string;
  readonly job: string;
  readonly task: string;
  readonly cpus?: number;
  readonly memoryMb?: number;
  readonly network: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

export interface ComposeEnvironmentOptions {
  readonly project: string;
  readonly composeFile: string;
  readonly overrideFile: string;
  readonly image?: string;
  readonly buildContext: string;
  readonly job: string;
  readonly task: string;
  readonly serviceNames: readonly string[];
  readonly cpus?: number;
  readonly memoryMb?: number;
  readonly allowInternet: boolean;
  readonly networkMode?: string;
  readonly timeoutMs: number;
}

export interface RunnerContainer {
  readonly id: string;
  readonly name: string;
  readonly job: string;
  readonly task: string;
  readonly createdAt: string;
}

export class Container implements Environment {
  readonly name: string;

  private constructor(name: string) {
    this.name = name;
  }

  static async start(options: ContainerOptions, signal?: AbortSignal): Promise<Container> {
    const args = [
      "run",
      "--detach",
      "--name",
      options.name,
      "--label",
      "eve-bench=1",
      "--label",
      `eve-bench.job=${options.job}`,
      "--label",
      `eve-bench.task=${options.task}`,
      "--entrypoint",
      "sh",
    ];
    if (options.cpus !== undefined) args.push("--cpus", String(options.cpus));
    const memoryMb = effectiveContainerMemoryMb(options.memoryMb);
    if (memoryMb !== undefined) args.push("--memory", `${memoryMb}m`);
    if (!options.network) args.push("--network", "none");
    for (const [key, value] of Object.entries(options.env ?? {}))
      args.push("--env", `${key}=${value}`);
    args.push(options.image, "-c", "sleep infinity");
    await dockerOk(args, { signal });
    return new Container(options.name);
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ProcessResult> {
    const pidFile = `/tmp/.eve-bench-${randomUUID()}.pid`;
    const wrapped = `echo $$ > ${pidFile}; exec sh -c "$0"`;
    const args = ["exec"];
    if (options.cwd) args.push("--workdir", options.cwd);
    for (const [key, value] of Object.entries(options.env ?? {}))
      args.push("--env", `${key}=${value}`);
    args.push(this.name, "sh", "-c", wrapped, command);
    const result = await docker(args, options);
    if (result.timedOut || result.aborted) {
      await killExec(["exec", this.name], pidFile);
    }
    return result;
  }

  async upload(hostPath: string, containerPath: string, signal?: AbortSignal): Promise<void> {
    await dockerOk(["cp", hostPath, `${this.name}:${containerPath}`], { signal });
  }

  async download(containerPath: string, hostPath: string, signal?: AbortSignal): Promise<boolean> {
    const result = await docker(["cp", `${this.name}:${containerPath}`, hostPath], { signal });
    return result.exitCode === 0;
  }

  async remove(): Promise<void> {
    await docker(["rm", "--force", "--volumes", this.name], { timeoutMs: 60_000 });
  }
}

export class ComposeEnvironment implements Environment {
  private readonly composeArgs: string[];

  private constructor(options: ComposeEnvironmentOptions) {
    this.composeArgs = composeArgs(options);
  }

  static async start(
    options: ComposeEnvironmentOptions,
    signal?: AbortSignal,
    log?: Writable,
  ): Promise<ComposeEnvironment> {
    await writeFile(options.overrideFile, createComposeOverride(options));
    const environment = new ComposeEnvironment(options);
    try {
      // Compose names images by project, which repeats for a rerun job; without --build it would
      // reuse an image built from an older copy of the task's environment.
      await dockerOk([...environment.composeArgs, "up", "-d", "--wait", "--build"], {
        timeoutMs: options.timeoutMs,
        signal,
        log,
      });
      return environment;
    } catch (error) {
      await environment.remove();
      throw error;
    }
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ProcessResult> {
    const pidFile = `/tmp/.eve-bench-${randomUUID()}.pid`;
    const wrapped = `echo $$ > ${pidFile}; exec sh -c "$0"`;
    const args = [...this.composeArgs, "exec", "-T"];
    if (options.cwd) args.push("--workdir", options.cwd);
    for (const [key, value] of Object.entries(options.env ?? {}))
      args.push("-e", `${key}=${value}`);
    args.push("main", "sh", "-c", wrapped, command);
    const result = await docker(args, options);
    if (result.timedOut || result.aborted) {
      await killExec([...this.composeArgs, "exec", "-T", "main"], pidFile);
    }
    return result;
  }

  async upload(hostPath: string, containerPath: string, signal?: AbortSignal): Promise<void> {
    await dockerOk([...this.composeArgs, "cp", hostPath, `main:${containerPath}`], { signal });
  }

  async download(
    containerPath: string,
    hostPath: string,
    signal?: AbortSignal,
    service = "main",
  ): Promise<boolean> {
    const result = await docker(
      [...this.composeArgs, "cp", `${service}:${containerPath}`, hostPath],
      { signal },
    );
    return result.exitCode === 0;
  }

  async remove(): Promise<void> {
    await docker([...this.composeArgs, "down", "-v", "--remove-orphans"], { timeoutMs: 60_000 });
  }
}

export function composeProjectName(job: string, task: string, attempt: number): string {
  const normalized = `eve-bench-${job}-${task}-${attempt}`
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  return normalized;
}

export function createComposeOverride(options: ComposeEnvironmentOptions): string {
  const labels = {
    "eve-bench": "1",
    "eve-bench.job": options.job,
    "eve-bench.task": options.task,
  };
  const main: Record<string, unknown> = {};
  if (options.image) main.image = options.image;
  else main.build = { context: options.buildContext };
  main.command = ["sh", "-c", "sleep infinity"];
  main.labels = labels;
  if (options.cpus !== undefined) main.cpus = options.cpus;
  const memoryMb = effectiveContainerMemoryMb(options.memoryMb);
  if (memoryMb !== undefined) main.mem_limit = `${memoryMb}m`;
  Object.assign(main, composeNetwork(options.allowInternet, options.networkMode));
  const services: Record<string, unknown> = { main };
  for (const service of new Set(options.serviceNames)) {
    if (service !== "main") services[service] = { labels };
  }
  return `${JSON.stringify({ services }, null, 2)}\n`;
}

function composeNetwork(allowInternet: boolean, networkMode: string | undefined): object {
  if (!allowInternet || networkMode === "none") return { network_mode: "none" };
  if (networkMode === "host") return { network_mode: "host" };
  // Harbor's "public" means the normal Compose network, which also keeps sidecars reachable.
  return {};
}

function composeArgs(options: ComposeEnvironmentOptions): string[] {
  return ["compose", "-p", options.project, "-f", options.composeFile, "-f", options.overrideFile];
}

async function killExec(prefix: readonly string[], pidFile: string): Promise<void> {
  const script = [
    `pid=$(cat ${pidFile} 2>/dev/null)`,
    'if [ -n "$pid" ]; then',
    '  kill -STOP "$pid" 2>/dev/null || true',
    '  tree="$pid"',
    "  changed=1",
    '  while [ "$changed" = 1 ]; do',
    "    changed=0",
    "    for f in /proc/[0-9]*/stat; do",
    '      [ -r "$f" ] || continue',
    "      p=${f#/proc/}; p=${p%/stat}",
    '      case " $tree " in *" $p "*) continue ;; esac',
    '      rest=$(cat "$f" 2>/dev/null) || continue',
    "      ppid=$(printf '%s' \"${rest##*) }\" | cut -d' ' -f2)",
    '      case " $tree " in *" $ppid "*)',
    '        kill -STOP "$p" 2>/dev/null || true',
    '        tree="$tree $p"',
    "        changed=1",
    "      ;; esac",
    "    done",
    "  done",
    '  kill -KILL -- -"$pid" 2>/dev/null || true',
    "  kill -KILL $tree 2>/dev/null || true",
    "fi",
    `rm -f ${pidFile} 2>/dev/null || true`,
  ].join("\n");
  await docker([...prefix, "sh", "-c", script], { timeoutMs: 10_000 });
}

export async function assertDockerAvailable(): Promise<void> {
  try {
    await dockerOk(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000 });
  } catch {
    throw new Error("Docker is unavailable; start the Docker daemon and retry.");
  }
}

export async function listRunnerContainers(
  filter: { job?: string } = {},
): Promise<RunnerContainer[]> {
  const args = [
    "ps",
    "-a",
    "--filter",
    "label=eve-bench=1",
    ...(filter.job ? ["--filter", `label=eve-bench.job=${filter.job}`] : []),
    "--format",
    "{{json .}}",
  ];
  const result = await dockerOk(args, { timeoutMs: 30_000 });
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Record<string, string>;
      return {
        id: row.ID ?? "",
        name: row.Names ?? "",
        job: labelValue(row.Labels, "eve-bench.job"),
        task: labelValue(row.Labels, "eve-bench.task"),
        createdAt: row.CreatedAt ?? "",
      };
    });
}

export async function removeRunnerContainers(
  filter: { job?: string } = {},
): Promise<RunnerContainer[]> {
  const containers = await listRunnerContainers(filter);
  if (containers.length > 0) {
    await dockerOk(["rm", "--force", "--volumes", ...containers.map((container) => container.id)], {
      timeoutMs: 60_000,
    });
  }
  return containers;
}

export function createBoundedLog(path: string): Writable {
  return createBoundedWritable(createWriteStream(path), LOG_LIMIT_BYTES);
}

export function createBoundedWritable(output: Writable, limitBytes: number): Writable {
  let written = 0;
  let truncated = false;
  return new Writable({
    write(chunk: Buffer | string, encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      const remaining = Math.max(0, limitBytes - written);
      const kept = bytes.subarray(0, remaining);
      written += kept.length;
      if (kept.length < bytes.length) truncated = true;
      if (kept.length === 0) callback();
      else output.write(kept, callback);
    },
    final(callback) {
      output.end(truncated ? LOG_TRUNCATED_LINE : undefined, callback);
    },
  });
}

export async function imageExists(tag: string): Promise<boolean> {
  const result = await docker(["image", "inspect", tag], { timeoutMs: 30_000 });
  return result.exitCode === 0;
}

const TRANSIENT_PULL_ERROR =
  /data limit exceeded|toomanyrequests|too many requests|rate limit|\b429\b|\b503\b|tls handshake timeout|i\/o timeout|unexpected EOF|connection reset by peer/iu;
const PULL_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

export function isTransientPullError(message: string): boolean {
  return TRANSIENT_PULL_ERROR.test(message);
}

export async function pullImage(image: string, options: ExecOptions = {}): Promise<void> {
  if (await imageExists(image)) return;
  for (let attempt = 0; ; attempt++) {
    try {
      await dockerOk(["pull", image], options);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const delayMs = PULL_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || options.signal?.aborted || !isTransientPullError(message)) {
        throw error;
      }
      options.log?.write(
        `[eve-bench] transient docker pull failure (${message.split("\n")[0]}); retrying in ${delayMs / 1000}s...\n`,
      );
      await waitAbortable(delayMs, options.signal);
    }
  }
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function buildImage(
  tag: string,
  contextDir: string,
  options: ExecOptions = {},
): Promise<void> {
  if (await imageExists(tag)) return;
  await dockerOk(["build", "--tag", tag, contextDir], options);
}

export async function containerArch(environment: Environment): Promise<"x64" | "arm64"> {
  const result = await environment.exec("uname -m", { timeoutMs: 10_000 });
  const machine = result.stdout.trim();
  if (machine === "x86_64") return "x64";
  if (machine === "aarch64") return "arm64";
  throw new Error(`Unsupported container architecture: ${machine || result.stderr.trim()}`);
}

async function dockerOk(args: readonly string[], options: ExecOptions): Promise<ProcessResult> {
  const result = await docker(args, options);
  if (result.exitCode !== 0) {
    const reason = result.timedOut
      ? "timed out"
      : result.aborted
        ? "aborted"
        : `exit ${result.exitCode}`;
    throw new Error(`docker ${args[0]} ${reason}: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result;
}

export function docker(args: readonly string[], options: ExecOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);
    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = appendHead(stdout, stdoutBytes, chunk, CAPTURE_LIMIT_BYTES);
      options.log?.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = appendHead(stderr, stderrBytes, chunk, CAPTURE_LIMIT_BYTES);
      options.log?.write(chunk);
    });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code) => {
      cleanup();
      resolve({
        exitCode: code,
        timedOut,
        aborted,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    function cleanup() {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  });
}

function appendHead(chunks: Buffer[], size: number, chunk: Buffer, limit: number): number {
  const kept = chunk.subarray(0, Math.max(0, limit - size));
  if (kept.length > 0) chunks.push(kept);
  return size + kept.length;
}

function labelValue(labels: string | undefined, key: string): string {
  const prefix = `${key}=`;
  return (
    labels
      ?.split(",")
      .find((label) => label.startsWith(prefix))
      ?.slice(prefix.length) ?? ""
  );
}
