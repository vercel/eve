import { chmod, lstat, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

import { isPathInsideOrEqual } from "#shared/path-inside.js";
import { isSecretEnvFilename, RegistryInstallValidationError } from "./registry-client.js";
import { serializeHeadlessSetupEvent, type HeadlessSetupEvent } from "./setup-headless.js";

interface Snapshot {
  readonly path: string;
  readonly contents?: Buffer;
  readonly mode?: number;
}

const PROJECT_INSTALL_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".env",
  ".env.example",
  ".env.local",
  ".env.development",
  ".env.development.local",
] as const;

function normalizeTargetPath(appRoot: string, rawTarget: string): string | undefined {
  const normalized = rawTarget.startsWith("~/") ? rawTarget.slice(2) : rawTarget;
  if (normalized.length === 0) return undefined;
  const absolute = resolve(appRoot, normalized);
  if (!isPathInsideOrEqual(absolute, appRoot)) return undefined;
  const projectRelative = relative(appRoot, absolute);
  if (projectRelative.length === 0 || projectRelative === ".") return undefined;
  return projectRelative;
}

function registryTargets(appRoot: string, item: unknown): string[] {
  if (typeof item !== "object" || item === null || !("files" in item)) return [];
  const files = (item as { files?: unknown }).files;
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (typeof file !== "object" || file === null || !("target" in file)) return [];
    const target = (file as { target?: unknown }).target;
    if (typeof target !== "string" || target.length === 0) return [];
    const normalized = normalizeTargetPath(appRoot, target);
    return normalized === undefined ? [] : [normalized];
  });
}

async function isSafeAncestorUnderRoot(
  canonicalAppRoot: string,
  targetPath: string,
): Promise<boolean> {
  let current = dirname(targetPath);
  for (;;) {
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = dirname(current);
        if (parent === current) return false;
        current = parent;
        continue;
      }
      return false;
    }
    try {
      const resolved = await realpath(current);
      if (!isPathInsideOrEqual(resolved, canonicalAppRoot)) return false;
      if (stats.isSymbolicLink()) {
        const targetStats = await stat(resolved).catch(() => undefined);
        if (targetStats === undefined) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
}

async function isSafeExistingPathUnderRoot(
  canonicalAppRoot: string,
  targetPath: string,
): Promise<boolean> {
  if (!(await isSafeAncestorUnderRoot(canonicalAppRoot, targetPath))) return false;
  try {
    await lstat(targetPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  try {
    const resolved = await realpath(targetPath);
    return isPathInsideOrEqual(resolved, canonicalAppRoot);
  } catch {
    return false;
  }
}

async function snapshotFile(canonicalAppRoot: string, path: string): Promise<Snapshot | undefined> {
  if (!(await isSafeAncestorUnderRoot(canonicalAppRoot, path))) return undefined;

  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { path };
    if (code === "ENOTDIR") return undefined;
    throw error;
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!isPathInsideOrEqual(resolvedTarget, canonicalAppRoot)) return undefined;

  if (stats.isSymbolicLink()) {
    const targetStats = await stat(resolvedTarget).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (targetStats === undefined || !targetStats.isFile()) return undefined;
    return {
      path,
      contents: await readFile(resolvedTarget),
      mode: targetStats.mode & 0o777,
    };
  }

  if (!stats.isFile()) return undefined;

  try {
    return { path, contents: await readFile(path), mode: stats.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path };
    throw error;
  }
}

async function rollbackRegistryInstall(
  appRoot: string,
  canonicalAppRoot: string,
  snapshots: readonly Snapshot[],
): Promise<{ readonly restored: boolean; readonly changed: readonly string[] }> {
  const changed: string[] = [];
  for (const snapshot of snapshots) {
    try {
      if (!(await isSafeExistingPathUnderRoot(canonicalAppRoot, snapshot.path))) {
        changed.push(relative(appRoot, snapshot.path));
        continue;
      }
      if (snapshot.contents === undefined) {
        await unlink(snapshot.path).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
        continue;
      }

      const secretEnv = isSecretEnvFilename(snapshot.path);
      const targetMode = secretEnv
        ? snapshot.mode !== undefined
          ? snapshot.mode & 0o600 || 0o600
          : 0o600
        : snapshot.mode;

      const currentStats = await stat(snapshot.path).catch(() => undefined);
      if (currentStats?.isFile() === true) {
        const currentContents = await readFile(snapshot.path).catch(() => undefined);
        const sameContents =
          currentContents !== undefined &&
          Buffer.from(currentContents).equals(Buffer.from(snapshot.contents));
        const sameMode =
          snapshot.mode === undefined || (currentStats.mode & 0o777) === snapshot.mode;
        if (sameContents && sameMode) continue;
        if ((currentStats.mode & 0o200) === 0) {
          await chmod(snapshot.path, (currentStats.mode & 0o777) | 0o200);
        }
      }

      if (secretEnv) {
        await writeFile(snapshot.path, snapshot.contents, { mode: targetMode! });
        await chmod(snapshot.path, targetMode!).catch(() => undefined);
      } else {
        await writeFile(snapshot.path, snapshot.contents);
        if (targetMode !== undefined) {
          await chmod(snapshot.path, targetMode).catch(() => undefined);
        }
      }
    } catch {
      changed.push(relative(appRoot, snapshot.path));
    }
  }
  return { restored: changed.length === 0, changed };
}

type RegistryInstallFailureCode = "pnpm_build_policy" | "dependency_install";

function registryInstallFailureCode(error: unknown): RegistryInstallFailureCode {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("ERR_PNPM_IGNORED_BUILDS") || message.includes("Ignored build scripts")
    ? "pnpm_build_policy"
    : "dependency_install";
}

function registryInstallFailureMessage(error: unknown, code: RegistryInstallFailureCode): string {
  if (error instanceof RegistryInstallValidationError) return error.message;
  return code === "pnpm_build_policy"
    ? "Dependency installation stopped because pnpm requires build-script decisions. Run `pnpm approve-builds`, then retry the eve add command."
    : "Dependency installation failed. Retry the eve add command in a terminal for details.";
}

export async function installRegistryItemTransaction(input: {
  readonly appRoot: string;
  readonly item: string;
  readonly registryItem: unknown;
  readonly plannedTargets?: readonly string[];
  readonly nonInteractive: boolean | undefined;
  readonly logger: { log(message: string): void };
  readonly install: (
    snapshotTargets: (targets: readonly string[]) => Promise<void>,
  ) => Promise<void>;
}): Promise<void> {
  const canonicalAppRoot = await realpath(input.appRoot).catch(() => resolve(input.appRoot));
  const snapshot: Snapshot[] = [];
  const seenPaths = new Set<string>();

  const snapshotTargets = async (targets: readonly string[]): Promise<void> => {
    const pathsToSnapshot: string[] = [];
    for (const target of targets) {
      const normalized = normalizeTargetPath(input.appRoot, target);
      if (normalized === undefined) continue;
      const absolute = resolve(input.appRoot, normalized);
      if (seenPaths.has(absolute)) continue;
      seenPaths.add(absolute);
      pathsToSnapshot.push(absolute);
    }
    if (pathsToSnapshot.length === 0) return;
    const entries = await Promise.all(
      pathsToSnapshot.map((path) => snapshotFile(canonicalAppRoot, path)),
    );
    for (const entry of entries) {
      if (entry !== undefined) snapshot.push(entry);
    }
  };

  await snapshotTargets([
    ...PROJECT_INSTALL_FILES,
    ...registryTargets(input.appRoot, input.registryItem),
    ...(input.plannedTargets ?? []),
  ]);

  try {
    await input.install(snapshotTargets);
  } catch (error) {
    const rollback = await rollbackRegistryInstall(input.appRoot, canonicalAppRoot, snapshot);
    const failureCode = registryInstallFailureCode(error);
    const message = registryInstallFailureMessage(error, failureCode);
    if (input.nonInteractive) {
      const failureEvent: Extract<HeadlessSetupEvent, { type: "failed" }> = {
        version: 1,
        type: "failed",
        item: input.item,
        completedItems: [],
        message,
        failureCode,
        rolledBack: rollback.restored,
      };
      if (rollback.changed.length > 0) failureEvent.changed = rollback.changed;
      input.logger.log(serializeHeadlessSetupEvent(failureEvent));
    }
    throw new Error(message, { cause: error });
  }
}
