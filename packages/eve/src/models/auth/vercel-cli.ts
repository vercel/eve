import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { createRequire } from "node:module";
import { isObject } from "#shared/guards.js";

async function readObject(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    if (Buffer.byteLength(raw) > 65_536) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function readCliConfiguration(): Promise<
  { directory: string; config: Record<string, unknown>; teamId?: string } | undefined
> {
  const home = homedir();
  const base =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : process.platform === "win32"
        ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
        : (process.env.XDG_DATA_HOME ?? join(home, ".local", "share"));
  for (const dir of [join(base, "com.vercel.cli"), join(home, ".now"), join(base, "now")]) {
    const config = await readObject(join(dir, "config.json"));
    if (config === undefined) continue;
    const teamId = typeof config.currentTeam === "string" ? config.currentTeam : undefined;
    return { directory: dir, config, teamId };
  }
  return undefined;
}

export async function readVercelCliTeam(): Promise<string | undefined> {
  return (await readCliConfiguration())?.teamId;
}

export async function readVercelCliConnection(): Promise<
  { token: string; teamId: string } | undefined
> {
  const configuration = await readCliConfiguration();
  if (!configuration?.teamId) return undefined;
  const token = await readCliToken(configuration);
  return token === undefined ? undefined : { token, teamId: configuration.teamId };
}

export async function readVercelCliToken(): Promise<string | undefined> {
  return readCliToken(await readCliConfiguration());
}

async function readCliToken(
  configuration: Awaited<ReturnType<typeof readCliConfiguration>>,
): Promise<string | undefined> {
  if (process.env.VERCEL_TOKEN) return process.env.VERCEL_TOKEN;
  if (!configuration) return undefined;
  const { directory: dir, config } = configuration;
  const storage = process.env.VERCEL_TOKEN_STORAGE ?? config.credStorage ?? "file";
  const path = join(dir, "auth.json");
  let auth: Record<string, unknown> | undefined;
  if (storage === "file") auth = await readObject(path);
  if (!auth && (storage === "keyring" || storage === "auto")) {
    const name = `cli:${createHash("sha256").update(path).digest("hex").slice(0, 16)}`;
    try {
      const raw = await readCliKeyring(name);
      const value: unknown = raw && raw.length <= 65_536 ? JSON.parse(raw) : undefined;
      if (isObject(value)) auth = value;
    } catch {
      if (storage === "keyring") return undefined;
    }
    if (!auth && storage === "auto") auth = await readObject(path);
  }
  if (typeof auth?.token !== "string" || !auth.token) return undefined;
  return auth.token;
}

const VERCEL_CLI_EXPIRED_MESSAGE = "Vercel CLI access expired. Run /login to reconnect.";
const VERCEL_CLI_LOCAL_SKIPPED_MESSAGE =
  "Vercel CLI access expired. Run /login to reconnect. (Skipped project-local Vercel CLI in node_modules/.bin; install globally with: npm i -g vercel@latest)";
const DEFAULT_WINDOWS_PATHEXT = ".com;.exe;.bat;.cmd";
const WINDOWS_CMD_META_CHARS = /[()%!^"<>&|;,= ]/g;
const WINDOWS_CMD_TARGET_QUOTE_CHARS = /[()%!^"<>&|;,= ]/;
const WINDOWS_FORBIDDEN_ARG_CHARS = /[\r\n\0]/;
const WINDOWS_FORBIDDEN_TARGET_CHARS = /["^%!\r\n\0]/;

function readEnvCaseInsensitive(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (process.platform !== "win32") return env[name];
  const target = name.toLowerCase();
  let matched: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      matched = value;
    }
  }
  return matched;
}

function vercelExecutableNames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  if (process.platform !== "win32") return ["vercel"];
  const raw = readEnvCaseInsensitive("PATHEXT", env) ?? DEFAULT_WINDOWS_PATHEXT;
  const parsed = raw
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0)
    .map((entry) => (entry.startsWith(".") ? entry : `.${entry}`));
  const extensions = parsed.length > 0 ? parsed : DEFAULT_WINDOWS_PATHEXT.split(";");
  return [...new Set(extensions)].map((extension) => `vercel${extension}`);
}

function formatWindowsCmdCommand(target: string, args: readonly string[]): string {
  if (WINDOWS_FORBIDDEN_ARG_CHARS.test(target) || WINDOWS_FORBIDDEN_TARGET_CHARS.test(target)) {
    throw new Error("Vercel CLI command contains unsafe Windows shell characters.");
  }
  const quotedTarget = WINDOWS_CMD_TARGET_QUOTE_CHARS.test(target) ? `"${target}"` : target;
  const quotedArgs = args.map((arg) => {
    if (WINDOWS_FORBIDDEN_ARG_CHARS.test(arg)) {
      throw new Error("Vercel CLI arguments cannot contain newline or NUL characters.");
    }
    const crtQuoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
    const escaped = crtQuoted.replace(WINDOWS_CMD_META_CHARS, "^$&");
    return escaped.replace(WINDOWS_CMD_META_CHARS, "^$&");
  });
  return `"${[quotedTarget, ...quotedArgs].join(" ")}"`;
}

function resolveTrustedWindowsComSpec(cwdRoots: readonly string[]): string {
  const configured = readEnvCaseInsensitive("ComSpec")?.trim();
  const systemRoot = readEnvCaseInsensitive("SystemRoot")?.trim();
  const candidate =
    configured && configured.length > 0
      ? configured
      : systemRoot && isAbsoluteNonUncDirectory(systemRoot)
        ? win32.join(systemRoot, "System32", "cmd.exe")
        : undefined;
  if (
    candidate === undefined ||
    !isAbsoluteNonUncDirectory(candidate) ||
    isInsideCurrentWorkingDirectory(candidate, cwdRoots)
  ) {
    throw new Error("Vercel CLI Windows shell path is unavailable.");
  }
  return candidate;
}

function resolveRefreshInvocation(
  commandPath: string,
  args: readonly string[],
  cwdRoots: readonly string[],
): {
  readonly command: string;
  readonly commandArgs: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
} {
  if (process.platform !== "win32" || /\.(?:exe|com)$/iu.test(commandPath)) {
    return { command: commandPath, commandArgs: args };
  }
  const comSpec = resolveTrustedWindowsComSpec(cwdRoots);
  return {
    command: comSpec,
    commandArgs: ["/d", "/s", "/c", formatWindowsCmdCommand(commandPath, args)],
    windowsVerbatimArguments: true,
  };
}

export async function refreshVercelCliConnection(): Promise<void> {
  const { executables, skippedLocal } = await resolveTrustedVercelExecutablesWithDiagnostics();
  const [executable] = executables;
  if (!executable) {
    const hasLocal = skippedLocal || (await hasSkippedLocalVercelCli());
    throw new Error(hasLocal ? VERCEL_CLI_LOCAL_SKIPPED_MESSAGE : VERCEL_CLI_EXPIRED_MESSAGE);
  }
  const env = buildSanitizedEnv(await sanitizeEnvPath());
  try {
    const invocation = resolveRefreshInvocation(
      executable.commandPath,
      ["whoami"],
      resolveCurrentWorkingDirectories(),
    );
    await promisify(execFile)(invocation.command, invocation.commandArgs, {
      env,
      timeout: 15_000,
      maxBuffer: 65_536,
      windowsHide: true,
      ...(invocation.windowsVerbatimArguments === true && { windowsVerbatimArguments: true }),
    });
  } catch {
    throw new Error(VERCEL_CLI_EXPIRED_MESSAGE);
  }
}

const DARWIN_ADMIN_GID = 80;

function pathApi() {
  return process.platform === "win32" ? win32 : posix;
}

function readEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return readEnvCaseInsensitive("PATH", env) ?? "";
}

function buildSanitizedEnv(sanitizedPath: string): NodeJS.ProcessEnv {
  if (process.platform !== "win32") {
    return { ...process.env, PATH: sanitizedPath };
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path") delete env[key];
  }
  env.PATH = sanitizedPath;
  env.NoDefaultCurrentDirectoryInExePath = "1";
  return env;
}

function normalizePathDirectory(directory: string): string {
  const normalized = pathApi().normalize(directory);
  if (normalized.length <= 1) return normalized;
  if (process.platform === "win32" && /^[a-zA-Z]:[\\/]?$/u.test(normalized)) {
    return normalized;
  }
  return normalized.replace(/[\\/]+$/u, "");
}

function hasNodeModulesBinSegment(directory: string): boolean {
  const segments = normalizePathDirectory(directory)
    .split(/[\\/]+/u)
    .filter(Boolean);
  for (let index = 0; index < segments.length - 1; index++) {
    if (
      segments[index]?.toLowerCase() === "node_modules" &&
      segments[index + 1]?.toLowerCase() === ".bin"
    ) {
      return true;
    }
  }
  return false;
}

function isFilesystemRoot(normalizedPath: string): boolean {
  if (normalizedPath === "/") return true;
  return process.platform === "win32" && /^[a-zA-Z]:[\\/]?$/u.test(normalizedPath);
}

function resolveCurrentWorkingDirectories(): readonly string[] {
  try {
    const cwd = process.cwd();
    const roots = [cwd];
    if (isAbsoluteNonUncDirectory(cwd)) {
      try {
        const canonical = realpathSync(cwd);
        if (canonical && canonical !== cwd) roots.push(canonical);
      } catch {}
    }
    return roots;
  } catch {
    return [];
  }
}

function isDirectoryInsideBase(directory: string, base: string): boolean {
  const normalizedDir = normalizePathDirectory(directory);
  const normalizedBase = normalizePathDirectory(base);
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const dir = caseInsensitive ? normalizedDir.toLowerCase() : normalizedDir;
  const root = caseInsensitive ? normalizedBase.toLowerCase() : normalizedBase;
  if (dir === root) return true;
  if (isFilesystemRoot(normalizedBase)) return false;
  return dir.startsWith(`${root}${pathApi().sep}`);
}

function isInsideCurrentWorkingDirectory(
  directory: string,
  cwdRoots: readonly string[] = resolveCurrentWorkingDirectories(),
): boolean {
  return cwdRoots.some((cwd) => isDirectoryInsideBase(directory, cwd));
}

function stripPathEntryQuotes(directory: string): string {
  if (
    process.platform === "win32" &&
    directory.length >= 2 &&
    directory.startsWith('"') &&
    directory.endsWith('"')
  ) {
    return directory.slice(1, -1);
  }
  return directory;
}

function isAbsoluteNonUncDirectory(directory: string): boolean {
  if (!directory) return false;
  return process.platform === "win32"
    ? /^[a-zA-Z]:[\\/]/u.test(directory)
    : pathApi().isAbsolute(directory);
}

function isAllowedPathDirectory(
  directory: string,
  cwdRoots: readonly string[] = resolveCurrentWorkingDirectories(),
): boolean {
  const candidate = stripPathEntryQuotes(directory);
  if (!isAbsoluteNonUncDirectory(candidate)) return false;
  if (hasNodeModulesBinSegment(candidate)) return false;
  if (isInsideCurrentWorkingDirectory(candidate, cwdRoots)) return false;
  return true;
}

function isTrustedPosixEntry(info: {
  readonly gid: number;
  readonly mode: number;
  readonly uid: number;
}): boolean {
  if ((info.mode & 0o002) !== 0) return false;
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const currentGid = typeof process.getgid === "function" ? process.getgid() : undefined;
  if (currentUid !== undefined) {
    if (info.uid !== currentUid && info.uid !== 0) return false;
    const isTrustedGroup =
      info.gid === 0 ||
      (currentGid !== undefined && info.gid === currentGid) ||
      (process.platform === "darwin" && info.gid === DARWIN_ADMIN_GID);
    if ((info.mode & 0o020) !== 0 && (info.uid !== currentUid || !isTrustedGroup)) {
      return false;
    }
    return true;
  }
  return (info.mode & 0o020) === 0;
}

async function isTrustedPosixDirectory(directory: string): Promise<boolean> {
  try {
    const info = await stat(directory);
    return info.isDirectory() && isTrustedPosixEntry(info);
  } catch {
    return false;
  }
}

async function isTrustedPosixDirectoryTree(directory: string): Promise<boolean> {
  const path = pathApi();
  let current = normalizePathDirectory(directory);
  while (true) {
    if (!(await isTrustedPosixDirectory(current))) return false;
    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

async function sanitizeEnvPath(): Promise<string> {
  const { delimiter: pathDelimiter } = pathApi();
  const cwdRoots = resolveCurrentWorkingDirectories();
  const trusted: string[] = [];
  for (const rawDirectory of readEnvPath().split(pathDelimiter)) {
    const candidate = stripPathEntryQuotes(rawDirectory);
    if (!isAllowedPathDirectory(candidate, cwdRoots)) continue;
    let resolvedDirectory: string;
    try {
      resolvedDirectory = await realpath(candidate);
    } catch {
      continue;
    }
    if (
      !isAbsoluteNonUncDirectory(resolvedDirectory) ||
      !isAllowedPathDirectory(resolvedDirectory, cwdRoots)
    ) {
      continue;
    }
    if (
      process.platform !== "win32" &&
      (!(await isTrustedPosixDirectoryTree(candidate)) ||
        (resolvedDirectory !== candidate &&
          !(await isTrustedPosixDirectoryTree(resolvedDirectory))))
    ) {
      continue;
    }
    trusted.push(resolvedDirectory);
  }
  return trusted.join(pathDelimiter);
}

async function hasFileAt(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function hasSkippedLocalVercelCli(): Promise<boolean> {
  const path = pathApi();
  const binaryNames = vercelExecutableNames();
  const candidateDirs = new Set<string>();
  for (const rawDirectory of readEnvPath().split(path.delimiter)) {
    const directory = stripPathEntryQuotes(rawDirectory);
    if (isAbsoluteNonUncDirectory(directory) && hasNodeModulesBinSegment(directory)) {
      candidateDirs.add(directory);
    }
  }
  try {
    let current = path.resolve(process.cwd());
    if (isAbsoluteNonUncDirectory(current)) {
      while (true) {
        candidateDirs.add(path.join(current, "node_modules", ".bin"));
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
  } catch {}
  for (const directory of candidateDirs) {
    for (const binaryName of binaryNames) {
      if (await hasFileAt(path.join(directory, binaryName))) {
        return true;
      }
    }
  }
  return false;
}

async function resolveTrustedVercelExecutablesWithDiagnostics(): Promise<{
  readonly executables: readonly { readonly commandPath: string; readonly resolvedPath: string }[];
  readonly skippedLocal: boolean;
}> {
  const path = pathApi();
  const binaryNames = vercelExecutableNames();
  const cwdRoots = resolveCurrentWorkingDirectories();
  const found: { readonly commandPath: string; readonly resolvedPath: string }[] = [];
  let skippedLocal = false;
  for (const rawDirectory of readEnvPath().split(path.delimiter)) {
    const directory = stripPathEntryQuotes(rawDirectory);
    if (!isAllowedPathDirectory(directory, cwdRoots)) continue;
    for (const binaryName of binaryNames) {
      try {
        const commandPath = path.join(directory, binaryName);
        const resolvedPath = await realpath(commandPath);
        const resolvedDir = path.dirname(resolvedPath);
        if (!isAbsoluteNonUncDirectory(resolvedDir)) {
          continue;
        }
        if (hasNodeModulesBinSegment(resolvedDir)) {
          skippedLocal = true;
          continue;
        }
        if (isInsideCurrentWorkingDirectory(resolvedDir, cwdRoots)) {
          continue;
        }
        if (process.platform !== "win32") {
          const execInfo = await stat(resolvedPath);
          if (
            !execInfo.isFile() ||
            !isTrustedPosixEntry(execInfo) ||
            !(await isTrustedPosixDirectoryTree(directory)) ||
            (resolvedDir !== directory && !(await isTrustedPosixDirectoryTree(resolvedDir)))
          ) {
            continue;
          }
        }
        found.push({ commandPath, resolvedPath });
        break;
      } catch {}
    }
  }
  return { executables: found, skippedLocal };
}

async function resolveTrustedVercelExecutables(): Promise<
  readonly { readonly commandPath: string; readonly resolvedPath: string }[]
> {
  return (await resolveTrustedVercelExecutablesWithDiagnostics()).executables;
}

async function isTrustedKeyringModule(
  cliRequire: ReturnType<typeof createRequire>,
  cwdRoots: readonly string[],
): Promise<boolean> {
  if (typeof cliRequire.resolve !== "function") return false;
  const path = pathApi();
  const modulePath = cliRequire.resolve("@napi-rs/keyring");
  const moduleDir = path.dirname(modulePath);
  if (
    !isAbsoluteNonUncDirectory(moduleDir) ||
    hasNodeModulesBinSegment(moduleDir) ||
    isInsideCurrentWorkingDirectory(moduleDir, cwdRoots)
  ) {
    return false;
  }
  const resolvedModulePath = await realpath(modulePath);
  const resolvedModuleDir = path.dirname(resolvedModulePath);
  if (
    !isAbsoluteNonUncDirectory(resolvedModuleDir) ||
    hasNodeModulesBinSegment(resolvedModuleDir) ||
    isInsideCurrentWorkingDirectory(resolvedModuleDir, cwdRoots)
  ) {
    return false;
  }
  if (process.platform !== "win32") {
    const fileInfo = await stat(resolvedModulePath);
    if (
      !fileInfo.isFile() ||
      !isTrustedPosixEntry(fileInfo) ||
      !(await isTrustedPosixDirectoryTree(moduleDir)) ||
      (resolvedModuleDir !== moduleDir && !(await isTrustedPosixDirectoryTree(resolvedModuleDir)))
    ) {
      return false;
    }
  }
  return true;
}

async function readCliKeyring(name: string): Promise<string | undefined> {
  const cwdRoots = resolveCurrentWorkingDirectories();
  for (const executable of await resolveTrustedVercelExecutables()) {
    try {
      let cliRequire = createRequire(executable.resolvedPath);
      if (process.platform === "win32")
        cliRequire = createRequire(cliRequire.resolve("vercel/package.json"));
      try {
        cliRequire = createRequire(cliRequire.resolve("@vercel/cli-auth/package.json"));
      } catch {}
      if (!(await isTrustedKeyringModule(cliRequire, cwdRoots))) continue;
      const keyring = cliRequire("@napi-rs/keyring") as {
        Entry: new (service: string, account: string) => { getPassword(): string | null };
      };
      return new keyring.Entry("com.vercel.vercel-cli", name).getPassword() ?? undefined;
    } catch {}
  }
  return undefined;
}
