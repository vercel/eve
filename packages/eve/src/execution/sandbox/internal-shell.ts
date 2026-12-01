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
  readonly runFast?: (options: InternalCommandOptions) => Promise<SandboxCommandResult>;
  readonly skillsRoot?: string;
  readonly spawnBounded?: (options: SandboxSpawnOptions) => Promise<SandboxProcess>;
}

const connectionFastPaths = new WeakMap<SandboxConnection<object>, ConnectionFastPaths>();
const sessionFastPaths = new WeakMap<object, SessionFastPaths>();

export function withConnectionFastPaths<Connection extends SandboxConnection<object>>(
  connection: Connection,
  paths: ConnectionFastPaths,
): Connection {
  connectionFastPaths.set(connection, paths);
  return connection;
}

export function getConnectionFastPaths(
  connection: SandboxConnection<object>,
): ConnectionFastPaths | undefined {
  return connectionFastPaths.get(connection);
}

export function withSessionFastPaths<Session extends object>(
  session: Session,
  paths: SessionFastPaths,
): Session {
  sessionFastPaths.set(session, paths);
  return session;
}

export const getSessionJobsRoot = (sandbox: object): string | undefined =>
  sessionFastPaths.get(sandbox)?.jobsRoot;

export const getSessionSkillsRoot = (sandbox: object): string | undefined =>
  sessionFastPaths.get(sandbox)?.skillsRoot;

export function forwardSessionFastPaths<Target extends object>(
  source: object,
  target: Target,
  wrapSignal?: (signal: AbortSignal | undefined) => AbortSignal,
): Target {
  const paths = sessionFastPaths.get(source);
  if (paths === undefined) return target;
  sessionFastPaths.set(
    target,
    wrapSignal === undefined
      ? paths
      : {
          ...(paths.jobsRoot !== undefined && { jobsRoot: paths.jobsRoot }),
          ...(paths.runFast !== undefined && {
            runFast: (options) =>
              paths.runFast!({ ...options, signal: wrapSignal(options.signal) }),
          }),
          ...(paths.skillsRoot !== undefined && { skillsRoot: paths.skillsRoot }),
          ...(paths.spawnBounded !== undefined && {
            spawnBounded: (options) =>
              paths.spawnBounded!({ ...options, signal: wrapSignal(options.signal) }),
          }),
        },
  );
  return target;
}

export async function runInternalCommand(
  sandbox: { readonly run: (options: SandboxRunOptions) => PromiseLike<SandboxCommandResult> },
  options: InternalCommandOptions,
): Promise<SandboxCommandResult> {
  const runner = sessionFastPaths.get(sandbox)?.runFast;
  if (runner !== undefined) return await runner(options);
  const { maxOutputBytes: _, ...runOptions } = options;
  return await sandbox.run(runOptions);
}

export async function spawnBoundedCommand(
  sandbox: { readonly spawn: (options: SandboxSpawnOptions) => PromiseLike<SandboxProcess> },
  options: SandboxSpawnOptions,
): Promise<SandboxProcess> {
  const spawner = sessionFastPaths.get(sandbox)?.spawnBounded;
  return spawner !== undefined && options.stdin !== true
    ? await spawner(options)
    : await sandbox.spawn(options);
}
