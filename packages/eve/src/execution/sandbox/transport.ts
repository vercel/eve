import { createHash, randomUUID } from "node:crypto";
import { access, cp, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";

import {
  withConnectionFastPaths,
  type ConnectionFastPaths,
} from "#execution/sandbox/internal-shell.js";
import { streamToBuffer } from "#execution/sandbox/stream-utils.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import { isErrnoCode } from "#shared/guards.js";
import type { SandboxCommandResult, SandboxProcess } from "#shared/sandbox-session.js";

export interface SandboxTransport<
  Extensions extends object = {},
> extends SandboxConnection<Extensions> {
  readonly dispose?: () => Promise<void>;
  readonly fastPaths?: ConnectionFastPaths;
}

const disposals = new WeakMap<SandboxConnection, () => Promise<void>>();

export function withSandboxConnectionDisposal<Connection extends SandboxConnection>(
  connection: Connection,
  dispose: () => Promise<void>,
): Connection {
  let pending: Promise<void> | undefined;
  disposals.set(connection, () => (pending ??= dispose()));
  return connection;
}

export const sandboxConnectionDisposal = (
  connection: SandboxConnection,
): (() => Promise<void>) | undefined => disposals.get(connection);

export function createTransportConnection<Extensions extends object = {}>(
  transport: SandboxTransport<Extensions>,
): SandboxConnection<Extensions> {
  const { dispose, fastPaths, ...connection } = transport;
  const conn = connection as SandboxConnection<Extensions>;
  if (fastPaths !== undefined) withConnectionFastPaths(conn, fastPaths);
  if (dispose !== undefined) withSandboxConnectionDisposal(conn, dispose);
  return conn;
}

export async function runBoundedProcess(
  proc: SandboxProcess,
  maxOutputBytes?: number,
): Promise<SandboxCommandResult> {
  let overflowed = false;
  const onOverflow =
    maxOutputBytes === undefined
      ? undefined
      : () => {
          if (overflowed) return;
          overflowed = true;
          void Promise.resolve(proc.kill()).catch(() => undefined);
        };
  const opts = maxOutputBytes === undefined ? undefined : { maxBytes: maxOutputBytes, onOverflow };
  const [stdoutBytes, stderrBytes, { exitCode }] = await Promise.all([
    streamToBuffer(proc.stdout, opts),
    streamToBuffer(proc.stderr, opts),
    proc.wait(),
  ]);
  if (overflowed) {
    throw new Error(`Sandbox internal command output exceeded the ${maxOutputBytes}-byte limit.`);
  }
  return {
    exitCode,
    stderr: new TextDecoder().decode(stderrBytes),
    stdout: new TextDecoder().decode(stdoutBytes),
  };
}

export const BASE_RUNTIME_SETUP_SCRIPT = [
  "set -e",
  `mkdir -p ${WORKSPACE_ROOT}`,
  'command -v bash >/dev/null 2>&1 || { echo "the sandbox image must provide bash" >&2; exit 70; }',
  "if [ ! /dev/fd -ef /proc/self/fd ]; then",
  '  [ ! -e /dev/fd ] || { echo "the sandbox runtime must expose open descriptors through /dev/fd" >&2; exit 70; }',
  '  [ -d /proc/self/fd ] || { echo "the sandbox runtime must provide /proc/self/fd" >&2; exit 70; }',
  "  ln -s /proc/self/fd /dev/fd 2>/dev/null || [ /dev/fd -ef /proc/self/fd ]",
  "fi",
  'test /dev/fd -ef /proc/self/fd || { echo "the sandbox runtime must expose open descriptors through /dev/fd" >&2; exit 70; }',
].join("\n");

export const createSandboxProviderIdentity = (value: unknown): string =>
  createHash("sha256").update(serializeIdentity(value, new WeakSet())).digest("hex");

function serializeIdentity(value: unknown, seen: WeakSet<object>): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "undefined") return "undefined";
  if (typeof value === "function") return `function:${value.toString()}`;
  if (Array.isArray(value)) return `[${value.map((e) => serializeIdentity(e, seen)).join(",")}]`;
  if (typeof value !== "object") {
    throw new Error(`Unsupported sandbox provider identity value: ${typeof value}`);
  }
  if (seen.has(value)) throw new Error("Sandbox provider identity values cannot be circular.");
  seen.add(value);
  const result = `{${Object.entries(value)
    .filter(([, e]) => e !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, e]) => `${JSON.stringify(k)}:${serializeIdentity(e, seen)}`)
    .join(",")}}`;
  seen.delete(value);
  return result;
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function publishDirectoryAtomically(
  targetPath: string,
  populate: (tempDir: string) => Promise<void>,
): Promise<boolean> {
  const tempDir = `${targetPath}.${randomUUID()}.tmp`;
  let published = false;
  try {
    await populate(tempDir);
    await mkdir(dirname(targetPath), { recursive: true });
    try {
      await rename(tempDir, targetPath);
      published = true;
      return true;
    } catch (error) {
      if (await pathExists(targetPath)) return false;
      throw error;
    }
  } finally {
    if (!published) await rm(tempDir, { force: true, recursive: true }).catch(() => {});
  }
}

export const copyDirectoryAtomically = async (src: string, dst: string): Promise<void> => {
  await publishDirectoryAtomically(dst, (tmp) =>
    cp(src, tmp, { recursive: true, verbatimSymlinks: true }),
  );
};

export async function touchDirectory(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now);
}

export const resolveLocalProviderPath = (
  cacheDir: string,
  provider: string,
  kind: "sessions" | "templates",
  key?: string,
): string =>
  key === undefined ? join(cacheDir, provider, kind) : join(cacheDir, provider, kind, key);

export const LOCAL_SANDBOX_TEMPLATE_RECENT_WINDOW_MS = 15 * 60 * 1000;
export const LOCAL_SANDBOX_TEMPLATE_RETAIN_COUNT = 5;

export function selectStaleTemplateEntries<T extends { readonly mtimeMs: number }>(
  entries: readonly T[],
  input: { readonly now: number; readonly recentWindowMs: number; readonly retainCount: number },
): T[] {
  return [...entries]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .filter((e, i) => i >= input.retainCount && input.now - e.mtimeMs > input.recentWindowMs);
}

export async function scanTemplateDirectory(directory: string, kind: "directory" | "file") {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  return await Promise.all(
    entries
      .filter((e) => (kind === "file" ? e.isFile() : e.isDirectory()))
      .map(async (e) => {
        const path = join(directory, e.name);
        return { mtimeMs: (await stat(path)).mtimeMs, name: e.name, path };
      }),
  );
}

interface OutputChannel {
  readonly stream: ReadableStream<Uint8Array>;
  close(): void;
  enqueue(chunk: Uint8Array): void;
  error(cause: unknown): void;
}

function createOutputChannel(): OutputChannel {
  let canceled = false;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    cancel: () => {
      canceled = true;
    },
    start: (c) => {
      controller = c;
    },
  });
  return {
    stream,
    close: () => {
      if (!canceled) controller.close();
    },
    enqueue: (chunk) => {
      if (!canceled) controller.enqueue(chunk);
    },
    error: (cause) => {
      if (!canceled) controller.error(cause);
    },
  };
}

export interface StreamingCommandHandle {
  kill?(): PromiseLike<void>;
}

export interface StreamingCommandFinished extends StreamingCommandHandle {
  readonly exitCode: number;
}

export async function adaptStreamingCommandToSandboxProcess(input: {
  readonly abortSignal?: AbortSignal;
  readonly onRelease?: () => void;
  readonly start: (streams: {
    readonly onStart: (command: StreamingCommandHandle) => void;
    readonly stderr: Writable;
    readonly stdout: Writable;
  }) => PromiseLike<StreamingCommandFinished>;
}): Promise<SandboxProcess> {
  const { abortSignal: signal, onRelease } = input;
  const stdout = createOutputChannel();
  const stderr = createOutputChannel();
  const started = Promise.withResolvers<StreamingCommandHandle>();
  let done = false;
  let released = false;
  let killPromise: Promise<void> | undefined;
  let startedCommand: StreamingCommandHandle | undefined;

  const releaseOnce = () => {
    if (released) return;
    released = true;
    onRelease?.();
  };
  const kill = () =>
    (killPromise ??= Promise.resolve().then(async () => {
      await startedCommand?.kill?.();
      releaseOnce();
    }));
  const killOnAbort = () => {
    if (!done && startedCommand !== undefined) void kill().catch(() => undefined);
  };
  const disarmKill = () => signal?.removeEventListener("abort", killOnAbort);
  signal?.addEventListener("abort", killOnAbort, { once: true });

  const toWritable = (ch: OutputChannel) => {
    const w = new Writable({
      write(chunk: Buffer | Uint8Array | string, encoding, cb) {
        ch.enqueue(
          typeof chunk === "string"
            ? Buffer.from(chunk, encoding as BufferEncoding)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
        cb();
      },
    });
    w.on("error", () => undefined);
    return w;
  };

  const settled = Promise.resolve()
    .then(() =>
      input.start({
        onStart(command) {
          startedCommand = command;
          started.resolve(command);
          if (signal?.aborted) killOnAbort();
        },
        stderr: toWritable(stderr),
        stdout: toWritable(stdout),
      }),
    )
    .then(
      (finished) => {
        startedCommand ??= finished;
        started.resolve(finished);
        done = true;
        disarmKill();
        releaseOnce();
        stdout.close();
        stderr.close();
        return { exitCode: finished.exitCode };
      },
      (error: unknown) => {
        if (signal?.aborted && startedCommand !== undefined) void kill().catch(() => undefined);
        started.reject(error);
        done = true;
        disarmKill();
        releaseOnce();
        const cause = signal?.aborted ? signal.reason : error;
        stdout.error(cause);
        stderr.error(cause);
        throw cause;
      },
    );
  settled.catch(() => undefined);
  await started.promise;
  return { stderr: stderr.stream, stdout: stdout.stream, wait: () => settled, kill };
}

export function adaptMultiplexedCommandToSandboxProcess<
  Log extends { readonly data: string },
>(input: {
  readonly abortSignal?: AbortSignal;
  readonly command: {
    kill(): PromiseLike<void>;
    logs(options: { readonly signal?: AbortSignal }): AsyncIterable<Log>;
    wait(options: { readonly signal?: AbortSignal }): PromiseLike<{ readonly exitCode: number }>;
  };
  readonly getOutput: (log: Log) => "stderr" | "stdout";
  readonly stdin?: {
    closeStdin(options: { readonly abortSignal?: AbortSignal }): PromiseLike<void>;
    writeStdin(
      data: Uint8Array,
      options: { readonly abortSignal?: AbortSignal },
    ): PromiseLike<void>;
  };
}): SandboxProcess {
  const { abortSignal: signal, command } = input;
  const encoder = new TextEncoder();
  const stdout = createOutputChannel();
  const stderr = createOutputChannel();
  const outputs = { stderr, stdout };
  const logsDone = (async () => {
    try {
      for await (const log of command.logs({ signal })) {
        outputs[input.getOutput(log)].enqueue(encoder.encode(log.data));
      }
      stdout.close();
      stderr.close();
    } catch (error) {
      const cause = signal?.aborted ? signal.reason : error;
      stdout.error(cause);
      stderr.error(cause);
      throw cause;
    }
  })();
  let waitPromise: Promise<{ exitCode: number }> | undefined;
  let killPromise: Promise<void> | undefined;
  const stopped = new AbortController();
  const kill = () => {
    stopped.abort();
    return (killPromise ??= Promise.resolve().then(() => command.kill()));
  };
  const killOnAbort = () => void kill().catch(() => undefined);
  const disarmKill = () => signal?.removeEventListener("abort", killOnAbort);
  if (signal?.aborted) killOnAbort();
  signal?.addEventListener("abort", killOnAbort, { once: true });
  void logsDone.then(disarmKill, () => undefined);

  let stdinAbort: AbortSignal | undefined;
  const signals = signal === undefined ? [stopped.signal] : [stopped.signal, signal];
  return {
    stdin:
      input.stdin === undefined
        ? undefined
        : new WritableStream<Uint8Array>({
            start: (c) => {
              stdinAbort = AbortSignal.any([...signals, c.signal]);
            },
            write: async (chunk) => {
              await input.stdin!.writeStdin(chunk, { abortSignal: stdinAbort });
            },
            close: async () => {
              await input.stdin!.closeStdin({ abortSignal: stdinAbort });
            },
            abort: async () => {
              const s = AbortSignal.any(signals);
              if (!s.aborted) await input.stdin!.closeStdin({ abortSignal: s });
            },
          }),
    stderr: stderr.stream,
    stdout: stdout.stream,
    wait: () =>
      (waitPromise ??= Promise.resolve().then(async () => {
        const finished = await command.wait({ signal });
        disarmKill();
        await logsDone;
        return { exitCode: finished.exitCode };
      })),
    kill,
  };
}
