import { access, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, posix, relative, sep, win32 } from "node:path";

import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  displayLocalWorkflowWorldDataDirectory,
  resolveLocalWorkflowWorldDataDirectory,
} from "#hosts/workflow/world-dir.js";
import {
  captureVercel,
  isTrustedPosixEntry,
  readAbsolutePathEntries,
  resolveVercelInvocation,
  windowsPathExtensions,
} from "#setup/primitives/run-vercel.js";

const VERCEL_VERSION_TIMEOUT_MS = 5_000;

export interface DevEnvironmentInfo {
  readonly eveVersion: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly vercelCliVersion?: string;
  readonly vercelCliPath?: string;
  readonly sessionsDirectory?: {
    readonly path: string;
    readonly bytes: number;
  };
}

export interface DevSessionStats {
  readonly prompts: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly toolCalls: Readonly<Record<string, number>>;
  readonly subagents: number;
}

export interface DevDiagnosticDump {
  readonly path: string;
  readonly displayPath: string;
  updateSessionStats(stats: DevSessionStats): void;
  close(): Promise<void>;
}

export interface CreateDevDiagnosticDumpOptions {
  readonly environment?: () => Promise<DevEnvironmentInfo>;
  readonly now?: () => Date;
}

export function createDevDiagnosticDump(
  appRoot: string,
  logPath: string,
  options: CreateDevDiagnosticDumpOptions = {},
): DevDiagnosticDump {
  const path = logPath.replace(/\.log$/, ".dump");
  const now = options.now ?? (() => new Date());
  const startedAt = now().getTime();

  let environment: DevEnvironmentInfo | undefined;
  let stats: DevSessionStats | undefined;
  let queue = Promise.resolve();
  let failed = false;
  let closed = false;

  const write = () => {
    if (closed || failed) return;
    const content = formatDump({
      at: now(),
      durationMs: now().getTime() - startedAt,
      environment,
      stats,
    });
    queue = queue
      .then(() => writeFile(path, content, { encoding: "utf8", mode: 0o600 }))
      .catch(() => {
        failed = true;
      });
  };

  write();
  void (options.environment ?? (() => collectDevEnvironmentInfo(appRoot)))()
    .then((collected) => {
      environment = collected;
      write();
    })
    .catch(() => {});

  return {
    path,
    displayPath: relative(appRoot, path).split(sep).join("/"),
    updateSessionStats(next) {
      stats = next;
      write();
    },
    async close() {
      if (closed) return;
      write();
      closed = true;
      await queue;
    },
  };
}

function formatDump(input: {
  readonly at: Date;
  readonly durationMs: number;
  readonly environment: DevEnvironmentInfo | undefined;
  readonly stats: DevSessionStats | undefined;
}): string {
  const document = {
    updatedAt: input.at.toISOString(),
    durationMs: input.durationMs,
    environment: input.environment ?? null,
    session: input.stats ?? null,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

async function collectDevEnvironmentInfo(appRoot: string): Promise<DevEnvironmentInfo> {
  const [vercelCli, sessionsDirectory] = await Promise.all([
    detectVercelCli(appRoot),
    measureSessionsDirectory(appRoot),
  ]);

  const info: {
    -readonly [Key in keyof DevEnvironmentInfo]: DevEnvironmentInfo[Key];
  } = {
    eveVersion: resolveInstalledPackageInfo().version,
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    ...vercelCli,
  };
  if (sessionsDirectory !== undefined) info.sessionsDirectory = sessionsDirectory;
  return info;
}

async function detectVercelCli(
  appRoot: string,
): Promise<{ vercelCliVersion?: string; vercelCliPath?: string }> {
  const invocation = resolveVercelInvocation(appRoot);
  const [result, path] = await Promise.all([
    captureVercel(["--version"], {
      cwd: appRoot,
      nonInteractive: true,
      timeoutMs: VERCEL_VERSION_TIMEOUT_MS,
    }),
    invocation.executable === "vercel"
      ? findOnPath("vercel")
      : Promise.resolve(invocation.executable),
  ]);
  const output = result.ok ? result.stdout : `${result.failure.stdout}\n${result.failure.stderr}`;
  const version = /(\d+\.\d+\.\d+\S*)/.exec(output)?.[1];
  const detected: { vercelCliVersion?: string; vercelCliPath?: string } = {};
  if (version !== undefined) detected.vercelCliVersion = version;
  if (path !== undefined) detected.vercelCliPath = path;
  return detected;
}

export interface FindOnPathOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly isExecutableFile?: (candidate: string) => Promise<boolean>;
}

function executableCandidates(
  executable: string,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (platform !== "win32") return [executable];
  const extensions = windowsPathExtensions(env);
  const lowered = executable.toLowerCase();
  if (extensions.some((extension) => lowered.endsWith(extension.toLowerCase()))) {
    return [executable];
  }
  return extensions.map((extension) => `${executable}${extension}`);
}

async function isTrustedPathDirectoryAsync(
  dirPath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const dirStat = await stat(dirPath);
    if (!dirStat.isDirectory()) return false;
    return platform === "win32" || isTrustedPosixEntry(dirStat, platform);
  } catch {
    return false;
  }
}

async function isTrustedExecutableAsync(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK | constants.X_OK);
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) return false;
    return platform === "win32" || isTrustedPosixEntry(fileStat, platform);
  } catch {
    return false;
  }
}

async function defaultIsTrustedExecutable(
  candidate: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    await access(candidate, constants.F_OK | constants.X_OK);
    const resolvedPath = await realpath(candidate);
    const pathOps = platform === "win32" ? win32 : posix;
    if (!(await isTrustedPathDirectoryAsync(pathOps.dirname(resolvedPath), platform))) {
      return false;
    }
    return await isTrustedExecutableAsync(resolvedPath, platform);
  } catch {
    return false;
  }
}

export async function findOnPath(
  executable: string,
  options: FindOnPathOptions = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const customCheck = options.isExecutableFile;
  const pathOps = platform === "win32" ? win32 : posix;
  const entries = readAbsolutePathEntries(platform, env);
  const candidates = executableCandidates(executable, platform, env);
  for (const entry of entries) {
    if (customCheck === undefined && !(await isTrustedPathDirectoryAsync(entry, platform))) {
      continue;
    }
    for (const name of candidates) {
      const candidate = pathOps.join(entry, name);
      const isTrusted =
        customCheck !== undefined
          ? await customCheck(candidate)
          : await defaultIsTrustedExecutable(candidate, platform);
      if (isTrusted) return candidate;
    }
  }
  return undefined;
}

export async function measureSessionsDirectory(
  appRoot: string,
): Promise<DevEnvironmentInfo["sessionsDirectory"]> {
  const directory = resolveLocalWorkflowWorldDataDirectory(appRoot);
  let entries;
  try {
    entries = await readdir(directory, { recursive: true, withFileTypes: true });
  } catch {
    return undefined;
  }

  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      bytes += (await stat(join(entry.parentPath, entry.name))).size;
    } catch {}
  }
  return { path: displayLocalWorkflowWorldDataDirectory(appRoot), bytes };
}
