import { Worker } from "node:worker_threads";

import type {
  JustBashCommand,
  JustBashCommandResult,
  JustBashCustomCommand,
  JustBashFilesystem,
  JustBashNetworkOptions,
} from "#sandbox/contracts/just-bash-sandbox.js";
import type { SandboxProcess } from "#public/sandbox/index.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";
import { shellQuote } from "#shared/shell-quote.js";

const MAX_IDLE_WORKERS = 2;
const WORKER_MAX_OLD_GEN_MB = 512;

export interface JustBashWorkerExecutorOptions {
  readonly commandTimeoutMs?: number;
  readonly customCommands?: readonly JustBashCustomCommand[];
  readonly filesystem: JustBashFilesystem;
  readonly filesystemRootPath: string | null;
  readonly initialEnv: Readonly<Record<string, string>>;
  readonly javascript?: boolean;
  readonly justBashEntrypoint: string;
  readonly network?: JustBashNetworkOptions;
  readonly python?: boolean;
}

export interface JustBashWorkerExecutor {
  dispose(): Promise<void>;
  getEnv(): Readonly<Record<string, string>>;
  spawn(options: {
    readonly command: string;
    readonly env: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly workingDirectory: string;
  }): Promise<SandboxProcess>;
}

interface WorkerExecMessage {
  readonly allPaths?: readonly string[];
  readonly baseEnv: Readonly<Record<string, string>>;
  readonly callEnv: Readonly<Record<string, string>>;
  readonly command: string;
  readonly id: number;
  readonly type: "exec";
  readonly workingDirectory: string;
}

interface WorkerFsRequest {
  readonly args: readonly unknown[];
  readonly id: number;
  readonly method: string;
  readonly type: "fs";
}

interface WorkerCmdRequest {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly id: number;
  readonly name: string;
  readonly stdin?: string;
  readonly type: "cmd";
}

interface WorkerResultMessage {
  readonly env: Readonly<Record<string, string>>;
  readonly exitCode: number;
  readonly id: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly type: "result";
}

interface WorkerErrorMessage {
  readonly id: number;
  readonly message: string;
  readonly type: "error";
}

type WorkerInboundMessage =
  | WorkerCmdRequest
  | WorkerErrorMessage
  | WorkerFsRequest
  | WorkerResultMessage;

const WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const { posix } = require("node:path");

const MUTATION_METHODS = new Set([
  "appendFile", "chmod", "cp", "createExclusive", "link",
  "mkdir", "mv", "rm", "symlink", "utimes", "writeFile",
]);

let nextRpcId = 1;
const pendingRpc = new Map();
let cachedAllPaths = [];

function callMain(payload) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    pendingRpc.set(id, { resolve, reject });
    parentPort.postMessage({ ...payload, id });
  });
}

function hydrateStat(value) {
  if (value && typeof value === "object" && typeof value.mtimeMs === "number") {
    const { mtimeMs, ...rest } = value;
    return { ...rest, mtime: new Date(mtimeMs) };
  }
  return value;
}

function createProxyFilesystem() {
  const asyncMethod = (method, transform) => async (...args) => {
    const res = await callMain({ type: "fs", method, args });
    return transform ? transform(res) : res;
  };
  const fs = {
    readFile: asyncMethod("readFile"),
    readFileBuffer: asyncMethod("readFileBuffer", (v) => (v instanceof Uint8Array ? v : new Uint8Array(v))),
    writeFile: asyncMethod("writeFile"),
    appendFile: asyncMethod("appendFile"),
    exists: asyncMethod("exists"),
    stat: asyncMethod("stat", hydrateStat),
    lstat: asyncMethod("lstat", hydrateStat),
    mkdir: asyncMethod("mkdir"),
    readdir: asyncMethod("readdir"),
    rm: asyncMethod("rm"),
    cp: asyncMethod("cp"),
    mv: asyncMethod("mv"),
    chmod: asyncMethod("chmod"),
    symlink: asyncMethod("symlink"),
    link: asyncMethod("link"),
    readlink: asyncMethod("readlink"),
    realpath: asyncMethod("realpath"),
    utimes: asyncMethod("utimes"),
    resolvePath: (base, path) => posix.resolve(base, path),
    getAllPaths: () => cachedAllPaths,
  };
  if (workerData.hasReaddirWithFileTypes) {
    fs.readdirWithFileTypes = asyncMethod("readdirWithFileTypes");
  }
  return fs;
}

function wrapTrustedMutations(filesystem, defenseInDepthBox) {
  return new Proxy(filesystem, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function" || property === "constructor") return value;
      if (!MUTATION_METHODS.has(property)) return value.bind(target);
      return (...args) => defenseInDepthBox.runTrustedAsync(() => Reflect.apply(value, target, args));
    },
  });
}

let justBashPromise;
function loadJustBash() {
  justBashPromise ??= import(workerData.justBashEntrypoint);
  return justBashPromise;
}

function buildCustomCommands(justBash) {
  const realpathCmd = justBash.defineCommand("realpath", async (args, context) => {
    const path = args.at(-1);
    if (args.length !== 4 || args[0] !== "-e" || args[1] !== "-z" || args[2] !== "--" || !path) {
      return { stdout: "", stderr: "realpath: expected -e -z -- path", exitCode: 2 };
    }
    try {
      const real = await context.fs.realpath(path);
      await context.fs.stat(real);
      return { stdout: real + "\\0", stderr: "", exitCode: 0 };
    } catch (error) {
      return { stdout: "", stderr: "realpath: " + String(error), exitCode: 1 };
    }
  });
  const proxied = workerData.customCommandNames.map((name) =>
    justBash.defineCommand(name, async (args, context) => {
      const envObj = {};
      if (context.env && typeof context.env.entries === "function") {
        for (const [k, v] of context.env.entries()) envObj[k] = v;
      }
      return await callMain({
        type: "cmd",
        name,
        args,
        cwd: context.cwd,
        env: envObj,
        stdin: typeof context.stdin === "string" ? context.stdin : undefined,
      });
    }),
  );
  return [realpathCmd, ...proxied];
}

let sandboxPromise;
async function getSandbox(baseEnv) {
  if (!sandboxPromise) {
    sandboxPromise = (async () => {
      const justBash = await loadJustBash();
      const fs = workerData.filesystemRootPath !== null
        ? wrapTrustedMutations(
            new justBash.ReadWriteFs({
              allowSymlinks: true,
              maxFileReadSize: Number.MAX_SAFE_INTEGER,
              root: workerData.filesystemRootPath,
            }),
            justBash.DefenseInDepthBox,
          )
        : createProxyFilesystem();
      const createOpts = {
        cwd: workerData.workspaceRoot,
        customCommands: buildCustomCommands(justBash),
        env: { ...baseEnv },
        fs,
        javascript: workerData.javascript,
        python: workerData.python,
      };
      if (workerData.network !== undefined) {
        createOpts.network = workerData.network;
      }
      return await justBash.Sandbox.create(createOpts);
    })();
  }
  return await sandboxPromise;
}

parentPort.on("message", async (message) => {
  if (message.type === "fsResult" || message.type === "cmdResult") {
    const entry = pendingRpc.get(message.id);
    if (!entry) return;
    pendingRpc.delete(message.id);
    if (message.ok) {
      entry.resolve(message.value);
    } else {
      const err = new Error(message.error?.message || "Worker RPC failed");
      if (message.error?.name) err.name = message.error.name;
      if (message.error?.code) err.code = message.error.code;
      entry.reject(err);
    }
    return;
  }
  if (message.type !== "exec") return;
  try {
    if (Array.isArray(message.allPaths)) {
      cachedAllPaths = message.allPaths;
    }
    const sandbox = await getSandbox(message.baseEnv);
    const finished = await sandbox.runCommand({
      args: [message.command],
      cmd: "eval",
      env: message.callEnv,
    });
    const [stdout, stderr] = await Promise.all([finished.stdout(), finished.stderr()]);
    parentPort.postMessage({
      type: "result",
      id: message.id,
      exitCode: finished.exitCode,
      stdout,
      stderr,
      env: { ...sandbox.bashEnvInstance.getEnv() },
    });
  } catch (error) {
    parentPort.postMessage({
      type: "error",
      id: message.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
`;

export function createJustBashWorkerExecutor(
  options: JustBashWorkerExecutorOptions,
): JustBashWorkerExecutor {
  const entrypoint = options.justBashEntrypoint;
  const customCommandsByName = new Map<string, JustBashCustomCommand>();
  const loadedCommandsByName = new Map<string, Promise<JustBashCommand>>();
  for (const command of options.customCommands ?? []) {
    customCommandsByName.set(command.name, command);
  }
  const customCommandNames = [...customCommandsByName.keys()];

  let currentEnv: Record<string, string> = { ...options.initialEnv };
  const idleWorkers: Worker[] = [];
  const activeWorkers = new Set<Worker>();
  const activeExecControllers = new Set<AbortController>();
  const hasReaddirWithFileTypes = typeof options.filesystem.readdirWithFileTypes === "function";
  let disposed = false;
  let nextExecId = 1;

  function createWorker(): Worker {
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_OLD_GEN_MB },
      workerData: {
        customCommandNames,
        filesystemRootPath: options.filesystemRootPath,
        hasReaddirWithFileTypes,
        javascript: options.javascript,
        justBashEntrypoint: entrypoint,
        network: options.network,
        python: options.python,
        workspaceRoot: WORKSPACE_ROOT,
      },
    });
    return worker;
  }

  function acquireWorker(): Worker {
    while (idleWorkers.length > 0) {
      const reused = idleWorkers.pop()!;
      reused.ref();
      activeWorkers.add(reused);
      return reused;
    }
    const created = createWorker();
    activeWorkers.add(created);
    return created;
  }

  function releaseWorker(worker: Worker, reusable: boolean): void {
    activeWorkers.delete(worker);
    if (reusable && !disposed && idleWorkers.length < MAX_IDLE_WORKERS) {
      worker.unref();
      idleWorkers.push(worker);
      return;
    }
    void worker.terminate().catch(() => {});
  }

  async function resolveCustomCommand(name: string): Promise<JustBashCommand> {
    let pending = loadedCommandsByName.get(name);
    if (pending === undefined) {
      const entry = customCommandsByName.get(name);
      if (entry === undefined) {
        throw new Error(`Unknown just-bash custom command "${name}".`);
      }
      pending = "load" in entry ? entry.load() : Promise.resolve(entry);
      loadedCommandsByName.set(name, pending);
    }
    return await pending;
  }

  async function handleFsRequest(request: WorkerFsRequest): Promise<unknown> {
    const method = Reflect.get(options.filesystem, request.method);
    if (typeof method !== "function") {
      throw new Error(`Unsupported just-bash filesystem method "${request.method}".`);
    }
    const value: unknown = await Reflect.apply(method, options.filesystem, [...request.args]);
    if (
      (request.method === "stat" || request.method === "lstat") &&
      value !== null &&
      typeof value === "object" &&
      "mtime" in value
    ) {
      const statValue = value as { readonly mtime: Date; readonly [key: string]: unknown };
      const { mtime, ...rest } = statValue;
      return { ...rest, mtimeMs: mtime instanceof Date ? mtime.getTime() : Number(mtime) };
    }
    return value;
  }

  async function handleCmdRequest(
    request: WorkerCmdRequest,
    signal: AbortSignal | undefined,
  ): Promise<JustBashCommandResult> {
    const command = await resolveCustomCommand(request.name);
    const context = {
      cwd: request.cwd,
      env: new Map(Object.entries(request.env)),
      fs: options.filesystem,
      signal,
      ...(request.stdin !== undefined && { stdin: request.stdin }),
    };
    return await command.execute([...request.args], context);
  }

  return {
    async dispose() {
      disposed = true;
      for (const controller of activeExecControllers) {
        controller.abort(new DOMException("The just-bash sandbox was stopped.", "AbortError"));
      }
      activeExecControllers.clear();
      const toStop = [...activeWorkers, ...idleWorkers];
      activeWorkers.clear();
      idleWorkers.length = 0;
      await Promise.all(toStop.map((worker) => worker.terminate().catch(() => {})));
    },
    getEnv() {
      return { ...currentEnv };
    },
    async spawn(spawnOptions) {
      if (spawnOptions.signal?.aborted) {
        throw spawnOptions.signal.reason instanceof Error
          ? spawnOptions.signal.reason
          : new DOMException("The operation was aborted.", "AbortError");
      }
      if (disposed) {
        throw new Error("The just-bash sandbox has been stopped.");
      }

      const worker = acquireWorker();
      const execId = nextExecId++;
      const encoder = new TextEncoder();
      const stdoutChannel = createStreamChannel();
      const stderrChannel = createStreamChannel();
      const waitDeferred = Promise.withResolvers<{ exitCode: number }>();
      const execController = new AbortController();
      activeExecControllers.add(execController);

      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      const cleanupListeners = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
        activeExecControllers.delete(execController);
        worker.off("message", onMessage);
        worker.off("error", onWorkerError);
        worker.off("exit", onWorkerExit);
        spawnOptions.signal?.removeEventListener("abort", onAbort);
      };

      const finish = (outcome: {
        readonly abortError?: unknown;
        readonly cancelReason?: unknown;
        readonly exitCode?: number;
        readonly reusable: boolean;
        readonly stderr?: string;
        readonly stdout?: string;
      }) => {
        if (settled) return;
        settled = true;
        if (!outcome.reusable) {
          execController.abort(
            outcome.abortError ??
              outcome.cancelReason ??
              new DOMException("The command was terminated.", "AbortError"),
          );
        }
        cleanupListeners();
        releaseWorker(worker, outcome.reusable);
        if (outcome.abortError !== undefined) {
          stdoutChannel.error(outcome.abortError);
          stderrChannel.error(outcome.abortError);
          waitDeferred.reject(outcome.abortError);
          return;
        }
        if (outcome.stdout !== undefined && outcome.stdout.length > 0) {
          stdoutChannel.enqueue(encoder.encode(outcome.stdout));
        }
        if (outcome.stderr !== undefined && outcome.stderr.length > 0) {
          stderrChannel.enqueue(encoder.encode(outcome.stderr));
        }
        stdoutChannel.close();
        stderrChannel.close();
        waitDeferred.resolve({ exitCode: outcome.exitCode ?? 1 });
      };

      const onAbort = () => {
        const reason =
          spawnOptions.signal?.reason ??
          new DOMException("The operation was aborted.", "AbortError");
        finish({ abortError: reason, reusable: false });
      };

      const onWorkerError = (error: Error) => {
        finish({
          exitCode: 2,
          reusable: false,
          stderr: `just-bash worker error: ${error.message}\n`,
        });
      };

      const onWorkerExit = (code: number) => {
        finish({
          exitCode: 2,
          reusable: false,
          stderr: `just-bash worker exited unexpectedly (code ${code}).\n`,
        });
      };

      const onMessage = (message: WorkerInboundMessage) => {
        if (settled) return;
        if (message.type === "fs") {
          void handleFsRequest(message).then(
            (value) => {
              if (!settled) {
                worker.postMessage({ id: message.id, ok: true, type: "fsResult", value });
              }
            },
            (error: unknown) => {
              if (!settled) {
                worker.postMessage({
                  error: serializeError(error),
                  id: message.id,
                  ok: false,
                  type: "fsResult",
                });
              }
            },
          );
          return;
        }
        if (message.type === "cmd") {
          void handleCmdRequest(message, execController.signal).then(
            (value) => {
              if (!settled) {
                worker.postMessage({ id: message.id, ok: true, type: "cmdResult", value });
              }
            },
            (error: unknown) => {
              if (!settled) {
                worker.postMessage({
                  error: serializeError(error),
                  id: message.id,
                  ok: false,
                  type: "cmdResult",
                });
              }
            },
          );
          return;
        }
        if (message.type === "result" && message.id === execId) {
          currentEnv = { ...message.env };
          finish({
            exitCode: message.exitCode,
            reusable: true,
            stderr: message.stderr,
            stdout: message.stdout,
          });
          return;
        }
        if (message.type === "error" && message.id === execId) {
          finish({
            exitCode: 2,
            reusable: false,
            stderr: `${message.message}\n`,
          });
        }
      };

      worker.on("message", onMessage);
      worker.on("error", onWorkerError);
      worker.on("exit", onWorkerExit);
      spawnOptions.signal?.addEventListener("abort", onAbort, { once: true });

      if (options.commandTimeoutMs !== undefined) {
        const limitMs = options.commandTimeoutMs;
        timeoutHandle = setTimeout(() => {
          finish({
            exitCode: 124,
            reusable: false,
            stderr: `Command timed out after ${limitMs}ms. Narrow the command or search scope and try again.\n`,
          });
        }, limitMs);
        timeoutHandle.unref?.();
      }

      const wrapped = `( cd ${shellQuote(spawnOptions.workingDirectory)} && {\n${spawnOptions.command}\n} )`;
      const execMessage: WorkerExecMessage = {
        ...(options.filesystemRootPath === null && {
          allPaths: safeGetAllPaths(options.filesystem),
        }),
        baseEnv: currentEnv,
        callEnv: spawnOptions.env,
        command: wrapped,
        id: execId,
        type: "exec",
        workingDirectory: spawnOptions.workingDirectory,
      };
      worker.postMessage(execMessage);

      waitDeferred.promise.catch(() => {});

      return {
        async kill() {
          finish({ exitCode: 124, reusable: false });
        },
        stderr: stderrChannel.stream,
        stdout: stdoutChannel.stream,
        wait: () => waitDeferred.promise,
      };
    },
  };
}

function safeGetAllPaths(filesystem: JustBashFilesystem): string[] {
  try {
    return filesystem.getAllPaths();
  } catch {
    return [];
  }
}

function serializeError(error: unknown): {
  readonly code?: string;
  readonly message: string;
  readonly name?: string;
} {
  if (error instanceof Error) {
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    return {
      ...(code !== undefined && { code }),
      message: error.message,
      name: error.name,
    };
  }
  return { message: String(error) };
}

function createStreamChannel() {
  let canceled = false;
  let closed = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
    },
    start(value) {
      controller = value;
    },
  });
  return {
    close() {
      if (!canceled && !closed) {
        closed = true;
        controller.close();
      }
    },
    enqueue(chunk: Uint8Array) {
      if (!canceled && !closed) {
        controller.enqueue(chunk);
      }
    },
    error(cause: unknown) {
      if (!canceled && !closed) {
        closed = true;
        controller.error(cause);
      }
    },
    stream,
  };
}
