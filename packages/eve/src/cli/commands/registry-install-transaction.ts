import { readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { serializeHeadlessSetupEvent, type HeadlessSetupEvent } from "./setup-headless.js";

interface Snapshot {
  readonly path: string;
  readonly contents?: Buffer;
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
  const projectRelative = relative(appRoot, absolute);
  if (
    projectRelative.length === 0 ||
    projectRelative === "." ||
    isAbsolute(projectRelative) ||
    projectRelative.startsWith("..")
  ) {
    return undefined;
  }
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

async function snapshotFile(path: string): Promise<Snapshot> {
  try {
    return { path, contents: await readFile(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path };
    throw error;
  }
}

async function snapshotRegistryInstall(
  appRoot: string,
  item: unknown,
  plannedTargets: readonly string[] = [],
): Promise<readonly Snapshot[]> {
  const extraTargets = plannedTargets.flatMap((target) => {
    const normalized = normalizeTargetPath(appRoot, target);
    return normalized === undefined ? [] : [normalized];
  });
  const paths = [
    ...new Set([...PROJECT_INSTALL_FILES, ...registryTargets(appRoot, item), ...extraTargets]),
  ];
  return await Promise.all(paths.map((path) => snapshotFile(resolve(appRoot, path))));
}

async function rollbackRegistryInstall(
  appRoot: string,
  snapshots: readonly Snapshot[],
): Promise<{ readonly restored: boolean; readonly changed: readonly string[] }> {
  const changed: string[] = [];
  for (const snapshot of snapshots) {
    try {
      if (snapshot.contents === undefined)
        await unlink(snapshot.path).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      else await writeFile(snapshot.path, snapshot.contents);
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
  readonly nonInteractive: boolean | undefined;
  readonly logger: { log(message: string): void };
  readonly install: () => Promise<void>;
}): Promise<void> {
  const snapshot = await snapshotRegistryInstall(
    input.appRoot,
    input.registryItem,
    input.plannedTargets,
  );
  try {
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
