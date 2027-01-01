import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";

import { withoutCodingAgentMarkers } from "./coding-agent-env.js";
import { createProcessOutputBuffer, type ProcessOutputHandler } from "./process-output.js";
import { armProcessAbort } from "./process-abort.js";

const CONNECT_FEATURE_FLAG_ENV: Readonly<Record<string, string>> = {
  FF_CONNECT_ENABLED: "1",
};

const VERCEL_NOT_FOUND_MESSAGE = "Vercel CLI not found. Install with: npm i -g vercel@latest";
const VERCEL_LOCAL_SKIPPED_MESSAGE =
  "Vercel CLI not found globally. Found a project-local Vercel CLI in node_modules/.bin, which eve skips. Install globally with: npm i -g vercel@latest";
const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const POSIX_GROUP_WRITABLE_MASK = 0o020;
const POSIX_WORLD_WRITABLE_MASK = 0o002;
const DARWIN_ADMIN_GID = 80;
const WINDOWS_DRIVE_ROOTED_PATH_PATTERN = /^[a-zA-Z]:[\\/]/u;

export interface PosixEntryStat {
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return env[name];
  const target = name.toLowerCase();
  let matched: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value !== undefined) {
      matched = value;
    }
  }
  return matched;
}

function mergeEnvCaseAware(
  base: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>>,
  platform: Platform,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base };
  if (platform !== "win32") {
    return Object.assign(merged, overrides);
  }
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey.toLowerCase() === lower && existingKey !== key) {
        delete merged[existingKey];
      }
    }
    merged[key] = value;
  }
  return merged;
}

function deletePathKeys(env: NodeJS.ProcessEnv, platform: Platform): void {
  if (platform !== "win32") {
    delete env.PATH;
    return;
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path") {
      delete env[key];
    }
  }
}

function normalizePathKey(value: string, platform: Platform): string {
  const pathOps = platform === "win32" ? win32 : posix;
  const normalized = pathOps.resolve(value);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function addAncestorNodeModulesBins(
  startDir: string,
  platform: Platform,
  target: Set<string>,
): void {
  const pathOps = platform === "win32" ? win32 : posix;
  let current = pathOps.resolve(startDir);
  while (true) {
    target.add(normalizePathKey(pathOps.join(current, "node_modules", ".bin"), platform));
    const parent = pathOps.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function ancestorNodeModulesBins(cwd: string | undefined, platform: Platform): Set<string> {
  const bins = new Set<string>();
  if (cwd === undefined || cwd.length === 0) return bins;
  addAncestorNodeModulesBins(cwd, platform, bins);
  try {
    addAncestorNodeModulesBins(realpathSync(cwd), platform, bins);
  } catch {
    try {
      addAncestorNodeModulesBins(realpathSync(existingDir(cwd)), platform, bins);
    } catch {}
  }
  return bins;
}

function isBlockedAncestorNodeModulesBin(
  entry: string,
  blockedBins: ReadonlySet<string>,
  platform: Platform,
): boolean {
  if (blockedBins.size === 0) return false;
  if (blockedBins.has(normalizePathKey(entry, platform))) return true;
  try {
    return blockedBins.has(normalizePathKey(realpathSync(entry), platform));
  } catch {
    return false;
  }
}

function sanitizeSpawnPath(
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform: Platform = process.platform,
): NodeJS.ProcessEnv {
  const pathOps = platform === "win32" ? win32 : posix;
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (platform === "win32") {
    nextEnv.NoDefaultCurrentDirectoryInExePath = "1";
  }
  const blockedBins = ancestorNodeModulesBins(cwd, platform);
  const entries = readAbsolutePathEntries(platform, env).filter(
    (entry) =>
      !isBlockedAncestorNodeModulesBin(entry, blockedBins, platform) &&
      isTrustedPathDirectory(entry, platform),
  );
  deletePathKeys(nextEnv, platform);
  if (entries.length === 0) {
    return nextEnv;
  }
  nextEnv.PATH = entries.join(pathOps.delimiter);
  return nextEnv;
}

function commandArgs(args: string[], nonInteractive: boolean | undefined): string[] {
  if (!nonInteractive || args.includes("--non-interactive")) return args;
  return [...args, "--non-interactive"];
}

function existingDir(dir: string): string {
  let current = resolve(dir);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export interface RunVercelOptions {
  cwd: string;
  extraEnv?: Readonly<Record<string, string>>;
  nonInteractive?: boolean;
  stdin?: string;
  onOutput?: ProcessOutputHandler;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const KILL_GRACE_MS = 5_000;

function armDeadline(
  child: ChildProcess,
  timeoutMs: number | undefined,
  onTimeout: () => void,
): () => void {
  if (timeoutMs === undefined) return () => {};
  const deadline = setTimeout(() => {
    onTimeout();
    child.kill("SIGTERM");
    const hardKill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    hardKill.unref();
    child.once("close", () => clearTimeout(hardKill));
  }, timeoutMs);
  deadline.unref();
  return () => clearTimeout(deadline);
}

function timeoutMessage(args: string[], timeoutMs: number): string {
  return `vercel ${args.join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s and was aborted.`;
}

function abortMessage(args: string[]): string {
  return `vercel ${args.join(" ")} was aborted.`;
}

function isAbortError(error: NodeJS.ErrnoException, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || error.name === "AbortError" || error.code === "ABORT_ERR";
}

interface VercelCliInvocation {
  command: string;
  commandArgs: string[];
  executable: string;
  windowsVerbatimArguments?: boolean;
}

type Platform = NodeJS.Platform;

const WINDOWS_CMD_META_CHARS = /[()%!^"<>&|;,= ]/g;
const WINDOWS_CMD_TARGET_QUOTE_CHARS = /[()%!^"<>&|;,= ]/;
const WINDOWS_FORBIDDEN_ARG_CHARS = /[\r\n\0]/;
const WINDOWS_FORBIDDEN_TARGET_CHARS = /["^%!\r\n\0]/;

function assertSafeWindowsArgument(value: string, label: string, cliLabel: string): void {
  if (WINDOWS_FORBIDDEN_ARG_CHARS.test(value)) {
    throw new Error(`${cliLabel} ${label} cannot contain newline or NUL characters.`);
  }
}

function escapeWindowsCmdMetaChars(value: string): string {
  return value.replace(WINDOWS_CMD_META_CHARS, "^$&");
}

function quoteWindowsCmdArgument(arg: string, doubleEscape: boolean, cliLabel: string): string {
  assertSafeWindowsArgument(arg, "arguments", cliLabel);
  const crtQuoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  const escaped = escapeWindowsCmdMetaChars(crtQuoted);
  return doubleEscape ? escapeWindowsCmdMetaChars(escaped) : escaped;
}

export function formatWindowsCmdCommand(
  target: string,
  args: readonly string[],
  cliLabel = "Vercel CLI",
): string {
  assertSafeWindowsArgument(target, "command", cliLabel);
  if (WINDOWS_FORBIDDEN_TARGET_CHARS.test(target)) {
    throw new Error(`${cliLabel} command contains unsafe Windows shell characters.`);
  }
  const quotedTarget = WINDOWS_CMD_TARGET_QUOTE_CHARS.test(target) ? `"${target}"` : target;
  const quotedArgs = args.map((arg) => quoteWindowsCmdArgument(arg, true, cliLabel));
  const inner = [quotedTarget, ...quotedArgs].join(" ");
  return `"${inner}"`;
}

export function isTrustedPosixEntry(
  entryStat: PosixEntryStat,
  platform: Platform = process.platform,
): boolean {
  if ((entryStat.mode & POSIX_WORLD_WRITABLE_MASK) !== 0) return false;
  if (typeof process.getuid !== "function") {
    return (entryStat.mode & POSIX_GROUP_WRITABLE_MASK) === 0;
  }
  const currentUid = process.getuid();
  if (entryStat.uid !== currentUid && entryStat.uid !== 0) return false;
  if ((entryStat.mode & POSIX_GROUP_WRITABLE_MASK) !== 0) {
    const currentGid = typeof process.getgid === "function" ? process.getgid() : undefined;
    const isTrustedGroup =
      (currentGid !== undefined && entryStat.gid === currentGid) ||
      entryStat.gid === 0 ||
      (platform === "darwin" && entryStat.gid === DARWIN_ADMIN_GID);
    if (entryStat.uid !== currentUid || !isTrustedGroup) {
      return false;
    }
  }
  return true;
}

export function windowsPathExtensions(env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = readEnvValue(env, "PATHEXT", "win32") ?? DEFAULT_WINDOWS_PATHEXT;
  const parsed = raw
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => (entry.startsWith(".") ? entry : `.${entry}`));
  return parsed.length > 0 ? parsed : DEFAULT_WINDOWS_PATHEXT.split(";");
}

function vercelExecutableNames(
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (platform !== "win32") return ["vercel"];
  return windowsPathExtensions(env).map((extension) => `vercel${extension}`);
}

function isTrustedAbsolutePath(entry: string, platform: Platform): boolean {
  if (entry.length === 0) return false;
  if (platform === "win32") return WINDOWS_DRIVE_ROOTED_PATH_PATTERN.test(entry);
  return posix.isAbsolute(entry);
}

export function readAbsolutePathEntries(
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const pathOps = platform === "win32" ? win32 : posix;
  const rawPath = readEnvValue(env, "PATH", platform) ?? "";
  return rawPath
    .split(pathOps.delimiter)
    .map((entry) => (platform === "win32" ? entry.trim().replace(/^"(.*)"$/u, "$1") : entry))
    .filter((entry) => isTrustedAbsolutePath(entry, platform));
}

function isTrustedPathDirectory(dirPath: string, platform: Platform): boolean {
  try {
    const dirStat = statSync(dirPath);
    if (!dirStat.isDirectory()) return false;
    return platform === "win32" || isTrustedPosixEntry(dirStat, platform);
  } catch {
    return false;
  }
}

function isTrustedExecutable(filePath: string, platform: Platform): boolean {
  try {
    accessSync(filePath, constants.F_OK | constants.X_OK);
    const fileStat = statSync(filePath);
    if (!fileStat.isFile()) return false;
    return platform === "win32" || isTrustedPosixEntry(fileStat, platform);
  } catch {
    return false;
  }
}

function findTrustedExecutable(filePath: string, platform: Platform): string | undefined {
  try {
    accessSync(filePath, constants.F_OK | constants.X_OK);
    const resolvedFilePath = realpathSync(filePath);
    const pathOps = platform === "win32" ? win32 : posix;
    if (!isTrustedPathDirectory(pathOps.dirname(resolvedFilePath), platform)) return undefined;
    if (!isTrustedExecutable(resolvedFilePath, platform)) return undefined;
    return filePath;
  } catch {
    return undefined;
  }
}

function findTrustedVercelOnPath(
  platform: Platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd?: string,
): string | undefined {
  const pathOps = platform === "win32" ? win32 : posix;
  const names = vercelExecutableNames(platform, env);
  const blockedBins = ancestorNodeModulesBins(cwd, platform);
  for (const dir of readAbsolutePathEntries(platform, env)) {
    if (isBlockedAncestorNodeModulesBin(dir, blockedBins, platform)) continue;
    if (!isTrustedPathDirectory(dir, platform)) continue;
    for (const name of names) {
      const binary = findTrustedExecutable(pathOps.join(dir, name), platform);
      if (binary !== undefined) return binary;
    }
  }
  return undefined;
}

function addRawAncestorNodeModulesBins(
  startDir: string,
  platform: Platform,
  target: Set<string>,
): void {
  const pathOps = platform === "win32" ? win32 : posix;
  let current = pathOps.resolve(startDir);
  while (true) {
    target.add(pathOps.join(current, "node_modules", ".bin"));
    const parent = pathOps.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

function hasExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.F_OK | constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function hasSkippedLocalVercel(
  cwd: string | undefined,
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const pathOps = platform === "win32" ? win32 : posix;
  const names = vercelExecutableNames(platform, env);
  const blockedBins = ancestorNodeModulesBins(cwd, platform);
  const candidateDirs = new Set<string>();
  for (const dir of readAbsolutePathEntries(platform, env)) {
    if (isBlockedAncestorNodeModulesBin(dir, blockedBins, platform)) {
      candidateDirs.add(dir);
    }
  }
  if (cwd !== undefined && cwd.length > 0) {
    addRawAncestorNodeModulesBins(cwd, platform, candidateDirs);
    try {
      addRawAncestorNodeModulesBins(realpathSync(cwd), platform, candidateDirs);
    } catch {
      try {
        addRawAncestorNodeModulesBins(realpathSync(existingDir(cwd)), platform, candidateDirs);
      } catch {}
    }
  }
  for (const dir of candidateDirs) {
    for (const name of names) {
      if (hasExecutableFile(pathOps.join(dir, name))) return true;
    }
  }
  return false;
}

function vercelNotFoundMessage(
  cwd: string | undefined,
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return hasSkippedLocalVercel(cwd, platform, env)
    ? VERCEL_LOCAL_SKIPPED_MESSAGE
    : VERCEL_NOT_FOUND_MESSAGE;
}

export function resolveVercelInvocation(
  cwd: string,
  args: string[] = [],
  platform: Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): VercelCliInvocation {
  const pathBinary = findTrustedVercelOnPath(platform, env, cwd);
  const executable = pathBinary ?? "vercel";
  if (platform === "win32") {
    if (pathBinary !== undefined && /\.(?:exe|com)$/iu.test(pathBinary)) {
      return { command: pathBinary, commandArgs: args, executable };
    }
    const comSpec = readEnvValue(env, "ComSpec", "win32")?.trim() || "cmd.exe";
    return {
      command: comSpec,
      commandArgs: ["/d", "/s", "/c", formatWindowsCmdCommand(executable, args)],
      executable,
      windowsVerbatimArguments: true,
    };
  }
  return { command: executable, commandArgs: args, executable };
}

function stdinMode(options: RunVercelOptions): "inherit" | "ignore" | "pipe" {
  if (options.stdin !== undefined) return "pipe";
  return options.nonInteractive ? "ignore" : "inherit";
}

function writeStdin(
  child: ChildProcess,
  input: string | undefined,
  onError: (error: NodeJS.ErrnoException) => void,
): void {
  if (input === undefined || child.stdin === null) return;
  child.stdin.once("error", onError);
  child.stdin.end(input, "utf8");
}

function stdioForRun(
  options: RunVercelOptions,
): ["inherit" | "ignore" | "pipe", "pipe", "pipe"] | "inherit" {
  if (options.onOutput || options.stdin !== undefined) {
    return [stdinMode(options), "pipe", "pipe"];
  }
  return options.nonInteractive ? ["ignore", "pipe", "pipe"] : "inherit";
}

type StdioChannel = "inherit" | "ignore" | "pipe";

type VercelStdio = "inherit" | [StdioChannel, StdioChannel, StdioChannel];

interface VercelRunFailure {
  code?: number | null;
  errno?: string;
  message: string;
}

type VercelRunOutcome =
  | { ok: true; stdout: string; stderr: string }
  | ({ ok: false; stdout: string; stderr: string } & VercelRunFailure);

interface VercelRunSpec<T> {
  stdio: VercelStdio;
  capture: boolean;
  reportWithoutRenderer: boolean;
  result(outcome: VercelRunOutcome): T;
}

function runVercelProcess<T>(
  args: string[],
  options: RunVercelOptions,
  spec: VercelRunSpec<T>,
): Promise<T> {
  if (options.signal?.aborted === true) {
    return Promise.resolve(
      spec.result({
        ok: false,
        stdout: "",
        stderr: "",
        errno: "ABORT_ERR",
        message: abortMessage(args),
      }),
    );
  }
  return new Promise<T>((resolvePromise) => {
    const cwd = existingDir(options.cwd);
    const mergedEnv = mergeEnvCaseAware(
      { ...withoutCodingAgentMarkers(process.env), ...CONNECT_FEATURE_FLAG_ENV },
      options.extraEnv ?? {},
      process.platform,
    );
    let invocation: VercelCliInvocation;
    try {
      invocation = resolveVercelInvocation(
        options.cwd,
        commandArgs(args, options.nonInteractive),
        process.platform,
        mergedEnv,
      );
    } catch (error) {
      resolvePromise(
        spec.result({
          ok: false,
          stdout: "",
          stderr: "",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    if (invocation.executable === "vercel") {
      const outcome: VercelRunOutcome = {
        ok: false,
        stdout: "",
        stderr: "",
        errno: "ENOENT",
        message: vercelNotFoundMessage(options.cwd, process.platform, mergedEnv),
      };
      if (options.onOutput !== undefined) {
        options.onOutput({ stream: "stderr", text: outcome.message });
      } else if (spec.reportWithoutRenderer) {
        process.stderr.write(`\n${outcome.message}\n`);
      }
      resolvePromise(spec.result(outcome));
      return;
    }
    const outputBuffer = options.onOutput && createProcessOutputBuffer(options.onOutput);
    const child = spawn(invocation.command, invocation.commandArgs, {
      cwd,
      stdio: spec.stdio,
      env: sanitizeSpawnPath(mergedEnv, options.cwd, process.platform),
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      signal: options.signal,
    });
    const disarmAbort = armProcessAbort(child, options.signal);
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      if (spec.capture) stdoutChunks.push(chunk.toString("utf8"));
      else outputBuffer?.write("stdout", chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (spec.capture) stderrChunks.push(chunk.toString("utf8"));
      outputBuffer?.write("stderr", chunk);
    });

    let settled = false;
    function settle(outcome: VercelRunOutcome, report: boolean): void {
      if (settled) return;
      settled = true;
      outputBuffer?.flush();
      if (report && !outcome.ok) {
        if (options.onOutput !== undefined) {
          options.onOutput({ stream: "stderr", text: outcome.message });
        } else if (spec.reportWithoutRenderer) {
          process.stderr.write(`\n${outcome.message}\n`);
        }
      }
      resolvePromise(spec.result(outcome));
    }
    function captured(): { stdout: string; stderr: string } {
      return { stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") };
    }
    function fail(failure: VercelRunFailure, report = true): void {
      settle({ ok: false, ...captured(), ...failure }, report);
    }

    const disarmDeadline = armDeadline(child, options.timeoutMs, () => {
      fail({ code: null, message: timeoutMessage(args, options.timeoutMs ?? 0) });
    });
    writeStdin(child, options.stdin, (error) => {
      fail({
        errno: error.code,
        message: `vercel ${args.join(" ")} stdin failed: ${error.message}`,
      });
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (isAbortError(error, options.signal)) return;
      disarmAbort();
      disarmDeadline();
      fail({
        errno: error.code,
        message:
          error.code === "ENOENT"
            ? VERCEL_NOT_FOUND_MESSAGE
            : `vercel ${args.join(" ")} failed: ${error.message}`,
      });
    });
    child.on("close", (code) => {
      disarmAbort();
      disarmDeadline();
      if (options.signal?.aborted === true) {
        fail({ code, errno: "ABORT_ERR", message: abortMessage(args) }, false);
        return;
      }
      if (code === 0) {
        settle({ ok: true, ...captured() }, false);
        return;
      }
      fail(
        code === null
          ? { code, message: abortMessage(args) }
          : { code, message: `vercel ${args.join(" ")} exited with code ${code}.` },
        code !== null,
      );
    });
  });
}

export async function runVercel(args: string[], options: RunVercelOptions): Promise<boolean> {
  return runVercelProcess(args, options, {
    stdio: stdioForRun(options),
    capture: false,
    reportWithoutRenderer: true,
    result: (outcome) => outcome.ok,
  });
}

export interface RunVercelCaptureResult {
  ok: boolean;
  stdout: string;
  stderr?: string;
}

export async function runVercelCaptureStdout(
  args: string[],
  options: RunVercelOptions,
): Promise<RunVercelCaptureResult> {
  return runVercelProcess(args, options, {
    stdio: [stdinMode(options), "pipe", options.onOutput ? "pipe" : "inherit"],
    capture: true,
    reportWithoutRenderer: true,
    result: ({ ok, stdout, stderr }) =>
      stderr.length === 0 ? { ok, stdout } : { ok, stdout, stderr },
  });
}

export interface VercelCaptureFailure {
  code?: number | null;
  errno?: string;
  stderr: string;
  stdout: string;
  message: string;
}

export type VercelCaptureResult =
  | { ok: true; stdout: string }
  | { ok: false; failure: VercelCaptureFailure };

function toCaptureFailure(outcome: Extract<VercelRunOutcome, { ok: false }>): VercelCaptureFailure {
  const failure: VercelCaptureFailure = {
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    message: outcome.message,
  };
  if (outcome.code !== undefined) failure.code = outcome.code;
  if (outcome.errno !== undefined) failure.errno = outcome.errno;
  return failure;
}

export async function captureVercel(
  args: string[],
  options: RunVercelOptions,
): Promise<VercelCaptureResult> {
  return runVercelProcess(args, options, {
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    capture: true,
    reportWithoutRenderer: false,
    result: (outcome) =>
      outcome.ok
        ? { ok: true, stdout: outcome.stdout }
        : { ok: false, failure: toCaptureFailure(outcome) },
  });
}
