import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

const CAPTURE_LIMIT_BYTES = 16 * 1024 * 1024;
const LOG_LIMIT_BYTES = 64 * 1024 * 1024;
const LOG_TRUNCATED_LINE = "[eve-bench] log truncated at 64 MiB\n";
const TRANSIENT_PULL_ERROR =
  /data limit exceeded|toomanyrequests|too many requests|rate limit|\b429\b|\b503\b|tls handshake timeout|i\/o timeout|unexpected EOF|connection reset by peer/iu;
const PULL_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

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

/** How one Docker CLI family addresses a running environment: a plain container or a Compose project. */
interface DockerTarget {
  readonly exec: readonly string[];
  readonly envFlag: string;
  readonly copy: readonly string[];
  readonly service: (service?: string) => string;
  readonly remove: readonly string[];
}

class DockerEnvironment implements Environment {
  readonly #target: DockerTarget;

  constructor(target: DockerTarget) {
    this.#target = target;
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ProcessResult> {
    const { exec, envFlag, service } = this.#target;
    const pidFile = `/tmp/.eve-bench-${randomUUID()}.pid`;
    const result = await docker(
      [
        ...exec,
        ...(options.cwd ? ["--workdir", options.cwd] : []),
        ...Object.entries(options.env ?? {}).flatMap(([key, value]) => [
          envFlag,
          `${key}=${value}`,
        ]),
        service(),
        "sh",
        "-c",
        `echo $$ > ${pidFile}; exec sh -c "$0"`,
        command,
      ],
      options,
    );
    if (result.timedOut || result.aborted) {
      await docker(
        [
          ...exec,
          service(),
          "sh",
          "-c",
          `pid=$(cat ${pidFile} 2>/dev/null); [ -n "$pid" ] && { kill -KILL -- -$pid 2>/dev/null; kill -KILL $pid 2>/dev/null; }; true`,
        ],
        { timeoutMs: 10_000 },
      );
    }
    return result;
  }

  async upload(hostPath: string, containerPath: string, signal?: AbortSignal): Promise<void> {
    await dockerOk([...this.#target.copy, hostPath, `${this.#target.service()}:${containerPath}`], {
      signal,
    });
  }

  async download(
    containerPath: string,
    hostPath: string,
    signal?: AbortSignal,
    service?: string,
  ): Promise<boolean> {
    const source = `${this.#target.service(service)}:${containerPath}`;
    const result = await docker([...this.#target.copy, source, hostPath], { signal });
    return result.exitCode === 0;
  }

  async remove(): Promise<void> {
    await docker(this.#target.remove, { timeoutMs: 60_000 });
  }
}

export async function startContainer(
  options: ContainerOptions,
  signal?: AbortSignal,
): Promise<Environment> {
  await dockerOk(
    [
      "run",
      "--detach",
      "--name",
      options.name,
      ...Object.entries(runnerLabels(options)).flatMap(([key, value]) => [
        "--label",
        `${key}=${value}`,
      ]),
      "--entrypoint",
      "sh",
      ...(options.cpus !== undefined ? ["--cpus", String(options.cpus)] : []),
      ...(options.memoryMb !== undefined ? ["--memory", `${options.memoryMb}m`] : []),
      ...(options.network ? [] : ["--network", "none"]),
      ...Object.entries(options.env ?? {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      options.image,
      "-c",
      "sleep infinity",
    ],
    { signal },
  );
  return new DockerEnvironment({
    exec: ["exec"],
    envFlag: "--env",
    copy: ["cp"],
    service: () => options.name,
    remove: ["rm", "--force", "--volumes", options.name],
  });
}

export async function startCompose(
  options: ComposeEnvironmentOptions,
  signal?: AbortSignal,
  log?: Writable,
): Promise<Environment> {
  await writeFile(options.overrideFile, createComposeOverride(options));
  const compose = [
    "compose",
    "-p",
    options.project,
    "-f",
    options.composeFile,
    "-f",
    options.overrideFile,
  ];
  const environment = new DockerEnvironment({
    exec: [...compose, "exec", "-T"],
    envFlag: "-e",
    copy: [...compose, "cp"],
    service: (service = "main") => service,
    remove: [...compose, "down", "-v", "--remove-orphans"],
  });
  try {
    await dockerOk([...compose, "up", "-d", "--wait", "--build"], {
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

export function composeProjectName(job: string, task: string, attempt: number): string {
  return `eve-bench-${job}-${task}-${attempt}`
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
}

export function createComposeOverride(options: ComposeEnvironmentOptions): string {
  const labels = runnerLabels(options);
  const networkMode =
    !options.allowInternet || options.networkMode === "none"
      ? "none"
      : options.networkMode === "host"
        ? "host"
        : undefined;
  const main: Record<string, unknown> = options.image
    ? { image: options.image }
    : { build: { context: options.buildContext } };
  main.command = ["sh", "-c", "sleep infinity"];
  main.labels = labels;
  if (options.cpus !== undefined) main.cpus = options.cpus;
  if (options.memoryMb !== undefined) main.mem_limit = `${options.memoryMb}m`;
  if (networkMode) main.network_mode = networkMode;
  const services: Record<string, unknown> = { main };
  for (const service of new Set(options.serviceNames)) {
    if (service !== "main") services[service] = { labels };
  }
  return `${JSON.stringify({ services }, null, 2)}\n`;
}

function runnerLabels(options: { readonly job: string; readonly task: string }) {
  return { "eve-bench": "1", "eve-bench.job": options.job, "eve-bench.task": options.task };
}

export async function assertDockerAvailable(): Promise<void> {
  try {
    await dockerOk(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000 });
  } catch {
    throw new Error("Docker is unavailable; start the Docker daemon and retry.");
  }
}

export interface RunnerContainer {
  readonly id: string;
  readonly name: string;
  readonly job: string;
  readonly task: string;
  readonly createdAt: string;
}

/** Removes the runner's labeled containers, optionally only one job's, and returns them. */
export async function removeRunnerContainers(
  filter: { job?: string } = {},
): Promise<RunnerContainer[]> {
  const listed = await dockerOk(
    [
      "ps",
      "-a",
      "--filter",
      "label=eve-bench=1",
      ...(filter.job ? ["--filter", `label=eve-bench.job=${filter.job}`] : []),
      "--format",
      "{{json .}}",
    ],
    { timeoutMs: 30_000 },
  );
  const containers = listed.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Record<string, string>;
      const label = (key: string) =>
        row.Labels?.split(",")
          .find((entry) => entry.startsWith(`${key}=`))
          ?.slice(key.length + 1) ?? "";
      return {
        id: row.ID ?? "",
        name: row.Names ?? "",
        job: label("eve-bench.job"),
        task: label("eve-bench.task"),
        createdAt: row.CreatedAt ?? "",
      };
    });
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
      const kept = bytes.subarray(0, Math.max(0, limitBytes - written));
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
      await sleep(delayMs, undefined, { signal: options.signal }).catch(() => undefined);
    }
  }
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

async function imageExists(tag: string): Promise<boolean> {
  return (await docker(["image", "inspect", tag], { timeoutMs: 30_000 })).exitCode === 0;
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

function docker(args: readonly string[], options: ExecOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout = boundedCapture();
    const stderr = boundedCapture();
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
    for (const [stream, capture] of [
      [child.stdout, stdout],
      [child.stderr, stderr],
    ] as const) {
      stream.on("data", (chunk: Buffer) => {
        capture.add(chunk);
        options.log?.write(chunk);
      });
    }
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code) => {
      cleanup();
      resolve({ exitCode: code, timedOut, aborted, stdout: stdout.text(), stderr: stderr.text() });
    });
  });
}

function boundedCapture() {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    add(chunk: Buffer) {
      const kept = chunk.subarray(0, Math.max(0, CAPTURE_LIMIT_BYTES - size));
      if (kept.length > 0) chunks.push(kept);
      size += kept.length;
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}
