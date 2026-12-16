import { readdir, rename } from "node:fs/promises";
import { join } from "node:path";

import { formatNodeEngineOverrideWarning } from "#setup/node-engine.js";
import type {
  detectDefaultPackageManager,
  detectInvokingPackageManager,
  detectPackageManager,
  PackageManagerKind,
} from "#setup/package-manager.js";
import {
  DEFAULT_EVE_PACKAGE_CONTRACT,
  type EvePackageContract,
} from "#setup/scaffold/create/project.js";
import type { WorkspaceRootMutation } from "#setup/scaffold/workspace-root.js";

export const CURRENT_DIRECTORY_PROJECT_NAME = ".";
export const EVE_INIT_PACKAGE_SPEC_ENV = "EVE_INIT_PACKAGE_SPEC";

export async function moveDirectoryContents(sourceRoot: string, targetRoot: string): Promise<void> {
  for (const entry of await readdir(sourceRoot)) {
    await rename(join(sourceRoot, entry), join(targetRoot, entry));
  }
}

export function uniqueWorkspaceRootMutations(
  mutations: readonly WorkspaceRootMutation[],
): WorkspaceRootMutation[] {
  const byKey = new Map<string, WorkspaceRootMutation>();
  for (const mutation of mutations) {
    const key = `${mutation.kind}:${mutation.path}`;
    const existing = byKey.get(key);
    byKey.set(key, {
      ...mutation,
      nodeEngineOverride: mutation.nodeEngineOverride ?? existing?.nodeEngineOverride,
    });
  }
  return [...byKey.values()];
}

export function formatWorkspaceRootMutationWarning(mutation: WorkspaceRootMutation): string {
  const target = mutation.kind === "package-json" ? "package.json" : "configuration";
  const suffix =
    mutation.nodeEngineOverride === undefined
      ? ""
      : ` (${formatNodeEngineOverrideWarning(mutation.nodeEngineOverride)})`;
  return `Updated workspace root ${target} at ${mutation.path}${suffix}`;
}

export async function resolveScaffoldPackageManager(
  projectPath: string,
  dependencies: {
    detectDefaultPackageManager?: typeof detectDefaultPackageManager;
    detectInvokingPackageManager: typeof detectInvokingPackageManager;
    detectPackageManager: typeof detectPackageManager;
  },
): Promise<PackageManagerKind> {
  const detected = await dependencies.detectPackageManager(projectPath);
  if (detected.source !== "default") {
    return detected.kind;
  }
  return (
    dependencies.detectInvokingPackageManager() ??
    dependencies.detectDefaultPackageManager?.() ??
    "pnpm"
  );
}

export function resolveInitEvePackageOverride(): EvePackageContract | undefined {
  const spec = process.env[EVE_INIT_PACKAGE_SPEC_ENV]?.trim();
  if (spec === undefined || spec.length === 0) {
    return undefined;
  }

  return {
    nodeEngine: DEFAULT_EVE_PACKAGE_CONTRACT.nodeEngine,
    version: spec,
  };
}
