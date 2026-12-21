import { chmod, lstat, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";

import { isPathInsideOrEqual } from "#shared/path-inside.js";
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

function isEnvFile(filePath: string): boolean {
  return /^\.env(\.|$)/u.test(basename(filePath));
}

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

async function snapshotFile(canonicalAppRoot: string, path: string): Promise<Snapshot | undefined> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path };
    throw error;
  }

  if (stats.isSymbolicLink()) {
    let resolvedTarget: string;
    try {
      resolvedTarget = await realpath(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (!isPathInsideOrEqual(resolvedTarget, canonicalAppRoot)) return undefined;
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

async function snapshotPaths(
  appRoot: string,
  canonicalAppRoot: string,
  paths: readonly string[],
): Promise<Snapshot[]> {
  const results = await Promise.all(
    paths.map((path) => snapshotFile(canonicalAppRoot, resolve(appRoot, path))),
  );
  return results.filter((entry): entry is Snapshot => entry !== undefined);
}

async function snapshotRegistryInstall(
  appRoot: string,
  canonicalAppRoot: string,
  item: unknown,
  plannedTargets: readonly string[] = [],
): Promise<Snapshot[]> {
  const extraTargets = plannedTargets.flatMap((target) => {
    const normalized = normalizeTargetPath(appRoot, target);
    return normalized === undefined ? [] : [normalized];
  });
  const paths = [
    ...new Set([...PROJECT_INSTALL_FILES, ...registryTargets(appRoot, item), ...extraTargets]),
  ];
  return await snapshotPaths(appRoot, canonicalAppRoot, paths);
}

async function rollbackRegistryInstall(
  appRoot: string,
  snapshots: readonly Snapshot[],
): Promise<{ readonly restored: boolean; readonly changed: readonly string[] }> {
  const changed: string[] = [];
  for (const snapshot of snapshots) {
    try {
      if (snapshot.contents === undefined) {
        await unlink(snapshot.path).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      } else if (isEnvFile(snapshot.path)) {
        const mode = snapshot.mode !== undefined ? snapshot.mode & 0o600 || 0o600 : 0o600;
        await writeFile(snapshot.path, snapshot.contents, { mode });
        await chmod(snapshot.path, mode).catch(() => undefined);
      } else {
        await writeFile(snapshot.path, snapshot.contents);
        if (snapshot.mode !== undefined) {
          await chmod(snapshot.path, snapshot.mode).catch(() => undefined);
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

function registryInstallFailureMessage(code: RegistryInstallFailureCode): string {
  return code === "pnpm_build_policy"
    ? "Dependency installation stopped because pnpm requires build-script decisions. Run `pnpm approve-builds`, then retry the eve add command."
    : "Dependency installation failed. Retry the eve add command in a terminal for details.";
}

export async function installRegistryItemTransaction(input: {
  readonly appRoot: string;
  readonly item: string;
  readonly registryItem: unknown;
  readonly plannedTargets?: readonly string[];
  readonly plan?: () => Promise<readonly string[]>;
  readonly nonInteractive: boolean | undefined;
  readonly logger: { log(message: string): void };
  readonly install: () => Promise<void>;
}): Promise<void> {
  const canonicalAppRoot = await realpath(input.appRoot).catch(() => resolve(input.appRoot));
  const snapshot = await snapshotRegistryInstall(
    input.appRoot,
    canonicalAppRoot,
    input.registryItem,
    input.plannedTargets,
  );
  const seenPaths = new Set(snapshot.map((entry) => entry.path));
  try {
    if (input.plan !== undefined) {
      const planned = await input.plan();
      const newRelPaths = [
        ...new Set(
          planned.flatMap((target) => {
            const normalized = normalizeTargetPath(input.appRoot, target);
            if (normalized === undefined) return [];
            const absolute = resolve(input.appRoot, normalized);
            return seenPaths.has(absolute) ? [] : [normalized];
          }),
        ),
      ];
      if (newRelPaths.length > 0) {
        const extraSnapshots = await snapshotPaths(input.appRoot, canonicalAppRoot, newRelPaths);
        for (const entry of extraSnapshots) {
          seenPaths.add(entry.path);
          snapshot.push(entry);
        }
      }
    }
    await input.install();
  } catch (error) {
    const rollback = await rollbackRegistryInstall(input.appRoot, snapshot);
    const failureCode = registryInstallFailureCode(error);
    const message = registryInstallFailureMessage(failureCode);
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
