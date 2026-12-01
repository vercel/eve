import { readFile, writeFile } from "node:fs/promises";

import { reconcileNodeEngine, type NodeEngineOverride } from "../../node-engine.js";
import { pathExists } from "../files.js";

export interface PackageJsonMutation {
  path: string;
  dependencies: string[];
  devDependencies: string[];
  scripts: string[];
}

export interface PackageJsonPatch {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  nodeEngineRequirement?: string;
}

export interface PackageJsonPatchResult {
  changed: boolean;
  nodeEngineOverride?: NodeEngineOverride;
}

interface PackageJsonShape {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  engines?: unknown;
  [key: string]: unknown;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const PACKAGE_DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export function declaresDependency(
  packageJson: unknown,
  dependencyName: string,
  fields: readonly (typeof PACKAGE_DEPENDENCY_FIELDS)[number][] = PACKAGE_DEPENDENCY_FIELDS,
): boolean {
  if (!isJsonObject(packageJson)) return false;
  for (const field of fields) {
    const block = packageJson[field];
    if (isJsonObject(block) && typeof block[dependencyName] === "string") return true;
  }
  return false;
}

export async function ensurePackageJsonDependencies(
  packageJsonPath: string,
  wanted: Readonly<Record<string, string>>,
): Promise<PackageJsonMutation[]> {
  if (!(await pathExists(packageJsonPath))) return [];
  const parsed: unknown = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const current =
    isJsonObject(parsed) && isJsonObject(parsed.dependencies) ? parsed.dependencies : {};
  const missing = Object.fromEntries(
    Object.entries(wanted).filter(([name, version]) => current[name] !== version),
  );
  const names = Object.keys(missing);
  if (names.length === 0) return [];

  await patchPackageJson(packageJsonPath, { dependencies: missing });
  return [{ path: packageJsonPath, dependencies: names, devDependencies: [], scripts: [] }];
}

const PATCHABLE_BLOCKS = ["dependencies", "devDependencies", "scripts"] as const;

export async function patchPackageJson(
  path: string,
  patch: PackageJsonPatch,
): Promise<PackageJsonPatchResult> {
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as PackageJsonShape;
  let changed = false;
  let nodeEngineOverride: NodeEngineOverride | undefined;

  for (const field of PATCHABLE_BLOCKS) {
    const block = patch[field];
    if (block === undefined) continue;
    parsed[field] = { ...parsed[field], ...block };
    changed = true;
  }
  if (patch.nodeEngineRequirement !== undefined) {
    const engines = isJsonObject(parsed.engines) ? parsed.engines : {};
    const reconciliation = reconcileNodeEngine(engines.node, patch.nodeEngineRequirement);
    if (reconciliation.kind === "added" || reconciliation.kind === "overridden") {
      parsed.engines = { ...engines, node: reconciliation.next };
      changed = true;
    }
    if (reconciliation.kind === "overridden") {
      nodeEngineOverride = reconciliation;
    }
  }

  if (changed) {
    await writeFile(path, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
  return { changed, nodeEngineOverride };
}
