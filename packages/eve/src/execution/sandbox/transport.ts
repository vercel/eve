import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import type {
  SandboxCommandResult,
  SandboxProcess,
  SandboxRemovePathOptions,
  SandboxWriteFilesOptions,
} from "#shared/sandbox-session.js";

export interface SandboxExecOptions {
  readonly command: string;
  readonly workingDirectory: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly stdin?: boolean;
  readonly shell?: "login" | "plain";
  readonly mode?: "run" | "stream" | "bounded";
}

export interface SandboxStat {
  readonly kind: "file" | "directory";
}

export interface SandboxTransport<Extensions extends object = {}> {
  readonly workspaceRoot?: string;
  readonly jobsRoot?: string;
  readonly skillsRoot?: string;
  readonly extensions?: Extensions;
  readonly dispose?: () => Promise<void>;
  exec(options: SandboxExecOptions): Promise<SandboxProcess>;
  readFile(options: {
    readonly path: string;
    readonly signal?: AbortSignal;
  }): Promise<Uint8Array | ReadableStream<Uint8Array> | null>;
  stat(path: string): Promise<SandboxStat | null>;
  writeFiles(options: SandboxWriteFilesOptions): Promise<void>;
  removePath(options: SandboxRemovePathOptions): Promise<void>;
  stop(): Promise<void>;
  close?(): Promise<void>;
}

const transports = new WeakMap<object, SandboxTransport<object>>();
const disposals = new WeakMap<SandboxConnection, () => Promise<void>>();

export function createTransportConnection<Extensions extends object = {}>(
  transport: SandboxTransport<Extensions>,
): SandboxConnection<Extensions> {
  const connection: SandboxConnection<Extensions> = {
    ...(transport.workspaceRoot !== undefined && { workspaceRoot: transport.workspaceRoot }),
    ...(transport.extensions !== undefined && { extensions: transport.extensions }),
    spawn: (options) => transport.exec({ ...options, shell: "login", mode: "stream" }),
    readFile: (options) => transport.readFile(options),
    writeFiles: (options) => transport.writeFiles(options),
    removePath: (options) => transport.removePath(options),
    stop: () => transport.stop(),
    ...(transport.close !== undefined && { close: () => transport.close!() }),
  };
  transports.set(connection, transport as SandboxTransport<object>);
  if (transport.dispose !== undefined) {
    let pending: Promise<void> | undefined;
    disposals.set(connection, () => (pending ??= transport.dispose!()));
  }
  return connection;
}

export const sandboxTransportOf = (value: object): SandboxTransport<object> | undefined =>
  transports.get(value);

export const sandboxConnectionDisposal = (
  connection: SandboxConnection,
): (() => Promise<void>) | undefined => disposals.get(connection);

export async function collectProcess(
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
  const [stdout, stderr, { exitCode }] = await Promise.all([
    streamToBuffer(proc.stdout, opts),
    streamToBuffer(proc.stderr, opts),
    proc.wait(),
  ]);
  if (overflowed) {
    throw new Error(`Sandbox internal command output exceeded the ${maxOutputBytes}-byte limit.`);
  }
  return {
    exitCode,
    stderr: new TextDecoder().decode(stderr),
    stdout: new TextDecoder().decode(stdout),
  };
}

export function completedProcess(result: SandboxCommandResult): SandboxProcess {
  return {
    stderr: bufferToStream(Buffer.from(result.stderr, "utf8")),
    stdout: bufferToStream(Buffer.from(result.stdout, "utf8")),
    wait: async () => ({ exitCode: result.exitCode }),
    kill: async () => {},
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
