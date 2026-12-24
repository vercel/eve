import type {
  SandboxConnection,
  SandboxReadTextRangeOptions,
  SandboxReadTextRangeResult,
} from "#sandbox/provider.js";
import type {
  SandboxCommandResult,
  SandboxProcess,
  SandboxRunOptions,
  SandboxSpawnOptions,
  SandboxWriteFilesOptions,
  SandboxWriteTextFileOptions,
} from "#shared/sandbox-session.js";

export type SessionTextRangeReader = (
  options: SandboxReadTextRangeOptions,
) => Promise<SandboxReadTextRangeResult | null | undefined>;

export function loginShellExecArgs(command: string, shell = "bash"): string[] {
  const execExit = `exec "${shell === "bash" ? "bash" : "$0"}" --noprofile --norc -c "exit \\$1" bash`;
  return [
    "-lc",
    `_eve_exec_exit() { ${execExit} "$1"; }; exit() { _eve_rc=\${1-$?}; [ "\${BASHPID:-$$}" = "$$" ] || builtin exit "$_eve_rc"; _eve_t=$(trap -p EXIT); trap - EXIT; if [ -n "$_eve_t" ]; then eval "set -- \${_eve_t#trap -- }"; _eve_ret() { return "$1"; }; _eve_ret "$_eve_rc"; eval "$1"; fi; _eve_exec_exit "$_eve_rc"; }; _eve_cmd=$1; shift; eval "$_eve_cmd"`,
    shell,
    command,
  ];
}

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

export type CanonicalWorkspaceFileResolution =
  | {
      readonly status: "ok";
      readonly canonicalRoot: string;
      readonly canonicalTarget: string;
    }
  | { readonly status: "outside_workspace" | "not_regular_file" | "missing" };

export type CanonicalWorkspaceFileResolver = (options: {
  readonly path: string;
  readonly root: string;
  readonly signal?: AbortSignal;
}) => Promise<CanonicalWorkspaceFileResolution>;

export interface ConnectionFastPaths {
  readonly homeDir?: string;
  readonly jobsRoot?: string;
  readonly readTextRange?: SessionTextRangeReader;
  readonly resolveCanonicalWorkspaceFile?: CanonicalWorkspaceFileResolver;
  readonly runFast?: ConnectionCommandRunner;
  readonly runLogin?: ConnectionCommandRunner;
  readonly skillsRoot?: string;
  readonly spawnBounded?: ConnectionBoundedSpawner;
  readonly supportsBackgroundJobs?: boolean;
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
  readonly homeDir?: string;
  readonly jobsRoot?: string;
  readonly readTextRange?: SessionTextRangeReader;
  readonly resolveCanonicalWorkspaceFile?: CanonicalWorkspaceFileResolver;
  readonly runFast?: SessionCommandRunner;
  readonly skillsRoot?: string;
  readonly spawnBounded?: SessionBoundedSpawner;
  readonly supportsBackgroundJobs?: boolean;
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

export function getSessionHomeDir(sandbox: object): string | undefined {
  return sessionFastPaths.get(sandbox)?.homeDir;
}

export function getSessionJobsRoot(sandbox: object): string | undefined {
  return sessionFastPaths.get(sandbox)?.jobsRoot;
}

export function getSessionSkillsRoot(sandbox: object): string | undefined {
  return sessionFastPaths.get(sandbox)?.skillsRoot;
}

export function getSessionTextRangeReader(sandbox: object): SessionTextRangeReader | undefined {
  return sessionFastPaths.get(sandbox)?.readTextRange;
}

export function sessionSupportsBackgroundJobs(sandbox: object): boolean {
  return sessionFastPaths.get(sandbox)?.supportsBackgroundJobs !== false;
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
  const {
    homeDir,
    jobsRoot,
    readTextRange,
    resolveCanonicalWorkspaceFile,
    runFast,
    skillsRoot,
    spawnBounded,
    supportsBackgroundJobs,
    writeCanonicalFiles,
  } = paths;
  sessionFastPaths.set(target, {
    ...(homeDir !== undefined && { homeDir }),
    ...(jobsRoot !== undefined && { jobsRoot }),
    ...(readTextRange !== undefined && {
      readTextRange: (options) => readTextRange({ ...options, signal: wrapSignal(options.signal) }),
    }),
    ...(resolveCanonicalWorkspaceFile !== undefined && {
      resolveCanonicalWorkspaceFile: (options) =>
        resolveCanonicalWorkspaceFile({ ...options, signal: wrapSignal(options.signal) }),
    }),
    ...(runFast !== undefined && {
      runFast: (options) =>
        runFast({
          ...options,
          signal:
            Reflect.get(options, Symbol.for("eve.sandbox.cleanup")) === true
              ? AbortSignal.timeout(5_000)
              : wrapSignal(options.signal),
        }),
    }),
    ...(skillsRoot !== undefined && { skillsRoot }),
    ...(spawnBounded !== undefined && {
      spawnBounded: (options) => spawnBounded({ ...options, signal: wrapSignal(options.signal) }),
    }),
    ...(supportsBackgroundJobs !== undefined && { supportsBackgroundJobs }),
    ...(writeCanonicalFiles !== undefined && {
      writeCanonicalFiles: (options) =>
        writeCanonicalFiles({ ...options, signal: wrapSignal(options.signal) }),
    }),
  });
  return target;
}

export async function resolveCanonicalWorkspaceFileFastPath(
  sandbox: object,
  options: { readonly path: string; readonly root: string; readonly signal?: AbortSignal },
): Promise<CanonicalWorkspaceFileResolution | undefined> {
  const resolver = sessionFastPaths.get(sandbox)?.resolveCanonicalWorkspaceFile;
  if (resolver === undefined) return undefined;
  return await resolver(options);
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
