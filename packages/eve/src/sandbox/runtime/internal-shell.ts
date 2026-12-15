import type { SandboxConnection } from "#sandbox/provider.js";
import type {
  SandboxCommandResult,
  SandboxProcess,
  SandboxRunOptions,
  SandboxSpawnOptions,
  SandboxWriteFilesOptions,
  SandboxWriteTextFileOptions,
} from "#shared/sandbox-session.js";

export interface ConnectionCommandOptions {
  readonly signal?: AbortSignal;
  readonly command: string;
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
}

export type ConnectionCommandRunner = (
  options: ConnectionCommandOptions,
) => Promise<SandboxCommandResult>;

export type ConnectionBoundedSpawner = (
  options: ConnectionCommandOptions,
) => Promise<SandboxProcess>;

export type ConnectionCanonicalFileWriter = (options: SandboxWriteFilesOptions) => Promise<void>;

export interface ConnectionFastPaths {
  readonly jobsRoot?: string | false;
  readonly runFast?: ConnectionCommandRunner;
  readonly runLogin?: ConnectionCommandRunner;
  readonly skillsRoot?: string;
  readonly spawnBounded?: ConnectionBoundedSpawner;
  readonly writeCanonicalFiles?: ConnectionCanonicalFileWriter;
}

export interface InternalCommandOptions extends SandboxRunOptions {
  readonly maxOutputBytes?: number;
  readonly readOnly?: boolean;
}

export type SessionCommandRunner = (
  options: InternalCommandOptions,
) => Promise<SandboxCommandResult>;

export type SessionBoundedSpawner = (options: SandboxSpawnOptions) => Promise<SandboxProcess>;

export interface CanonicalWriteFilesOptions extends SandboxWriteFilesOptions {
  readonly evictPaths?: readonly string[];
}

export interface CanonicalWriteTextFileOptions extends SandboxWriteTextFileOptions {
  readonly evictPaths?: readonly string[];
}

export type SessionCanonicalFileWriter = (options: CanonicalWriteFilesOptions) => Promise<void>;

export interface SessionFastPaths {
  readonly jobsRoot?: string | false;
  readonly runFast?: SessionCommandRunner;
  readonly skillsRoot?: string;
  readonly spawnBounded?: SessionBoundedSpawner;
  readonly writeCanonicalFiles?: SessionCanonicalFileWriter;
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

export function getSessionJobsRoot(sandbox: object): SessionFastPaths["jobsRoot"] {
  return sessionFastPaths.get(sandbox)?.jobsRoot;
}

export function getSessionSkillsRoot(sandbox: object): string | undefined {
  return sessionFastPaths.get(sandbox)?.skillsRoot;
}

export function forwardSessionFastPaths<Target extends object>(
  source: object,
  target: Target,
  wrapSignal?: (signal: AbortSignal | undefined) => AbortSignal,
): Target {
  const paths = sessionFastPaths.get(source);
  if (paths === undefined) return target;
  if (wrapSignal === undefined) {
    sessionFastPaths.set(target, paths);
    return target;
  }
  const { jobsRoot, runFast, skillsRoot, spawnBounded, writeCanonicalFiles } = paths;
  sessionFastPaths.set(target, {
    ...(jobsRoot !== undefined && { jobsRoot }),
    ...(runFast !== undefined && {
      runFast: (options) => runFast({ ...options, signal: wrapSignal(options.signal) }),
    }),
    ...(skillsRoot !== undefined && { skillsRoot }),
    ...(spawnBounded !== undefined && {
      spawnBounded: (options) => spawnBounded({ ...options, signal: wrapSignal(options.signal) }),
    }),
    ...(writeCanonicalFiles !== undefined && {
      writeCanonicalFiles: (options) =>
        writeCanonicalFiles({ ...options, signal: wrapSignal(options.signal) }),
    }),
  });
  return target;
}

export async function runInternalCommand(
  sandbox: { readonly run: (options: SandboxRunOptions) => PromiseLike<SandboxCommandResult> },
  options: InternalCommandOptions,
): Promise<SandboxCommandResult> {
  const runner = sessionFastPaths.get(sandbox)?.runFast;
  if (runner !== undefined) {
    return await runner(options);
  }
  const { maxOutputBytes: _maxOutputBytes, readOnly: _readOnly, ...runOptions } = options;
  return await sandbox.run(runOptions);
}

export async function spawnBoundedCommand(
  sandbox: { readonly spawn: (options: SandboxSpawnOptions) => PromiseLike<SandboxProcess> },
  options: SandboxSpawnOptions,
): Promise<SandboxProcess> {
  const spawner = sessionFastPaths.get(sandbox)?.spawnBounded;
  if (spawner !== undefined && options.stdin !== true) {
    return await spawner(options);
  }
  return await sandbox.spawn(options);
}

export function isCanonicalSandboxPath(path: string): boolean {
  if (path.length === 0 || !path.startsWith("/") || path.includes("\0")) return false;
  if (path === "/") return true;
  if (path.endsWith("/")) return false;
  for (const segment of path.slice(1).split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
  }
  return true;
}

export function hasCanonicalFileWriter(sandbox: object): boolean {
  return sessionFastPaths.get(sandbox)?.writeCanonicalFiles !== undefined;
}

export async function writeCanonicalFiles(
  sandbox: { readonly writeFiles: (options: SandboxWriteFilesOptions) => PromiseLike<void> },
  options: CanonicalWriteFilesOptions,
): Promise<void> {
  const writer = sessionFastPaths.get(sandbox)?.writeCanonicalFiles;
  if (writer !== undefined && options.files.every((file) => isCanonicalSandboxPath(file.path))) {
    await writer(options);
    return;
  }
  await sandbox.writeFiles({ files: options.files, signal: options.signal });
}

export async function writeCanonicalTextFile(
  sandbox: {
    readonly writeTextFile: (options: SandboxWriteTextFileOptions) => PromiseLike<void>;
  },
  options: CanonicalWriteTextFileOptions,
): Promise<void> {
  const writer = sessionFastPaths.get(sandbox)?.writeCanonicalFiles;
  if (writer !== undefined && isCanonicalSandboxPath(options.path)) {
    await writer({
      evictPaths: options.evictPaths,
      files: [
        {
          content: Buffer.from(options.content, (options.encoding ?? "utf-8") as BufferEncoding),
          path: options.path,
        },
      ],
      signal: options.signal,
    });
    return;
  }
  const { evictPaths: _evictPaths, ...writeOptions } = options;
  await sandbox.writeTextFile(writeOptions);
}
