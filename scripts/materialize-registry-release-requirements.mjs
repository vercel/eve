import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { readJson, writeJson } from "./lib/maintenance.mjs";

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function materializeRegistryRequirements(registry, requirements, eveVersion) {
  if (!isRecord(registry) || !Array.isArray(registry.items)) {
    throw new Error("registry must contain an items array");
  }
  if (!isRecord(requirements) || !Array.isArray(requirements.items)) {
    throw new Error("registry release requirements must contain an items array");
  }
  if (typeof eveVersion !== "string" || !versionPattern.test(eveVersion)) {
    throw new Error(`invalid eve release version: ${String(eveVersion)}`);
  }

  const known = new Map(registry.items.filter(isRecord).map((item) => [item.name, item]));
  for (const name of requirements.items) {
    if (typeof name !== "string") throw new Error("registry release item names must be strings");
    const item = known.get(name);
    if (item === undefined)
      throw new Error(`registry release requirement names unknown item ${name}`);
    if (!isRecord(item.meta) || !isRecord(item.meta.eve)) {
      throw new Error(`registry item ${name} has no eve metadata`);
    }
    item.meta.eve.requires = `>=${eveVersion}`;
  }
  return registry;
}

/**
 * Pins each item named in the staged-requirements sidecar to `>=` the selected
 * eve version, then deletes the sidecar: it is one release's intent, so the
 * generated release PR consumes it exactly once. No sidecar, nothing to do.
 */
export async function materializeRegistryReleaseRequirements({
  registryPath = join("apps", "docs", "registry.json"),
  requirementsPath = join("apps", "docs", "registry.staged-requirements.json"),
  packagePath = join("packages", "eve", "package.json"),
} = {}) {
  if (!existsSync(requirementsPath)) return;
  const registry = materializeRegistryRequirements(
    readJson(registryPath),
    readJson(requirementsPath),
    readJson(packagePath).version,
  );
  writeJson(registryPath, registry);
  rmSync(requirementsPath);
}

if (import.meta.main) await materializeRegistryReleaseRequirements();
