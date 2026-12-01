import {
  collectProcess,
  type SandboxStat,
  type SandboxTransport,
} from "#execution/sandbox/transport.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import type {
  SandboxCommandResult,
  SandboxProcess,
  SandboxRunOptions,
  SandboxSpawnOptions,
} from "#shared/sandbox-session.js";

export interface ConnectionCommandOptions {
  readonly signal?: AbortSignal;
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
}

export interface ConnectionFastPaths {
  readonly jobsRoot?: string;
  readonly runFast?: (options: ConnectionCommandOptions) => Promise<SandboxCommandResult>;
  readonly runLogin?: (options: ConnectionCommandOptions) => Promise<SandboxCommandResult>;
  readonly skillsRoot?: string;
  readonly spawnBounded?: (options: ConnectionCommandOptions) => Promise<SandboxProcess>;
}

export interface InternalCommandOptions extends SandboxRunOptions {
  readonly maxOutputBytes?: number;
}

export interface SessionFastPaths {
  readonly jobsRoot?: string;
  readonly skillsRoot?: string;
}

type InternalSandbox = {
  readonly run: (options: SandboxRunOptions) => PromiseLike<SandboxCommandResult>;
  readonly resolvePath?: (path: string) => string;
};

const DEFAULT_INTERNAL_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const boundText = (text: string, maxBytes: number): string => {
  const bytes = new TextEncoder().encode(text);
  return bytes.byteLength <= maxBytes
    ? text
    : new TextDecoder().decode(bytes.subarray(0, maxBytes));
};

const sessionFastPaths = new WeakMap<object, SessionFastPaths>();
const sessionTransports = new WeakMap<object, SandboxTransport<object>>();
const sessionRunners = new WeakMap<
  object,
  (options: InternalCommandOptions) => Promise<SandboxCommandResult>
>();

export function registerSessionCommandRunner(
  sandbox: object,
  run: (options: InternalCommandOptions) => Promise<SandboxCommandResult>,
): void {
  sessionRunners.set(sandbox, run);
}

export const getConnectionFastPaths = (
  _connection: SandboxConnection<object>,
): ConnectionFastPaths | undefined => undefined;

export function withSessionFastPaths<Session extends object>(
  session: Session,
  paths: SessionFastPaths,
): Session {
  sessionFastPaths.set(session, paths);
  return session;
}

export const setSessionTransport = (session: object, transport: SandboxTransport<object>): void => {
  sessionTransports.set(session, transport);
};

export const getSessionJobsRoot = (sandbox: object): string | undefined =>
  sessionTransports.get(sandbox)?.jobsRoot ?? sessionFastPaths.get(sandbox)?.jobsRoot;

export const getSessionSkillsRoot = (sandbox: object): string | undefined =>
  sessionTransports.get(sandbox)?.skillsRoot ?? sessionFastPaths.get(sandbox)?.skillsRoot;

export function forwardSessionBindings<Target extends object>(
  source: object,
  target: Target,
  wrapSignal?: (signal: AbortSignal | undefined) => AbortSignal,
): Target {
  const transport = sessionTransports.get(source);
  if (transport !== undefined) {
    sessionTransports.set(
      target,
      wrapSignal === undefined
        ? transport
        : {
            ...transport,
            exec: (options) => transport.exec({ ...options, signal: wrapSignal(options.signal) }),
            readFile: (options) =>
              transport.readFile({ ...options, signal: wrapSignal(options.signal) }),
          },
    );
  }
  const runner = sessionRunners.get(source);
  if (runner !== undefined) {
    sessionRunners.set(
      target,
      wrapSignal === undefined
        ? runner
        : (options) => runner({ ...options, signal: wrapSignal(options.signal) }),
    );
  }
  const paths = sessionFastPaths.get(source);
  if (paths !== undefined) sessionFastPaths.set(target, paths);
  return target;
}

const workingDirectory = (sandbox: InternalSandbox, path: string | undefined): string => {
  const requested = path ?? ".";
  return sandbox.resolvePath?.(requested) ?? requested;
};

export async function runInternalCommand(
  sandbox: InternalSandbox,
  options: InternalCommandOptions,
): Promise<SandboxCommandResult> {
  const maxOutputBytes = Math.min(
    options.maxOutputBytes ?? DEFAULT_INTERNAL_MAX_OUTPUT_BYTES,
    DEFAULT_INTERNAL_MAX_OUTPUT_BYTES,
  );
  const transport = sessionTransports.get(sandbox);
  if (transport !== undefined) {
    return await collectProcess(
      await transport.exec({
        command: options.command,
        ...(options.env !== undefined && { env: options.env }),
        workingDirectory: workingDirectory(sandbox, options.workingDirectory),
        ...(options.signal !== undefined && { signal: options.signal }),
        shell: "plain",
        mode: "run",
      }),
      maxOutputBytes,
    );
  }
  const runner = sessionRunners.get(sandbox);
  if (runner !== undefined) return await runner({ ...options, maxOutputBytes });
  const result = await sandbox.run({
    command: options.command,
    ...(options.env !== undefined && { env: options.env }),
    ...(options.workingDirectory !== undefined && {
      workingDirectory: options.workingDirectory,
    }),
    ...(options.signal !== undefined && { signal: options.signal }),
  });
  return {
    ...result,
    stderr: boundText(result.stderr, maxOutputBytes),
    stdout: boundText(result.stdout, maxOutputBytes),
  };
}

export async function spawnBoundedCommand(
  sandbox: InternalSandbox & {
    readonly spawn: (options: SandboxSpawnOptions) => PromiseLike<SandboxProcess>;
  },
  options: SandboxSpawnOptions,
): Promise<SandboxProcess> {
  const transport = sessionTransports.get(sandbox);
  if (transport === undefined) return await sandbox.spawn(options);
  return await transport.exec({
    command: options.command,
    ...(options.env !== undefined && { env: options.env }),
    workingDirectory: workingDirectory(sandbox, options.workingDirectory),
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.stdin !== undefined && { stdin: options.stdin }),
    shell: "login",
    mode: options.stdin === undefined ? "bounded" : "stream",
  });
}

export async function statSandboxPath(
  sandbox: object,
  path: string,
): Promise<SandboxStat | null | undefined> {
  return await sessionTransports.get(sandbox)?.stat(path);
}
