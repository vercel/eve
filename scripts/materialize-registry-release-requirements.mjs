import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const registryPath = fileURLToPath(new URL("../apps/docs/registry.json", import.meta.url));
const requirementsPath = fileURLToPath(
  new URL("../apps/docs/registry.staged-requirements.json", import.meta.url),
);
const registryOutputDir = fileURLToPath(new URL("../apps/docs/public/r", import.meta.url));
const evePackagePath = fileURLToPath(new URL("../packages/eve/package.json", import.meta.url));
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function materializeRegistryRequirements(
  registry,
  requirements,
  eveVersion,
  operator = ">=",
) {
  if (!isRecord(registry) || !Array.isArray(registry.items)) {
    throw new Error("registry must contain an items array");
  }
  if (!isRecord(requirements) || !Array.isArray(requirements.items)) {
    throw new Error("registry release requirements must contain an items array");
  }
  if (typeof eveVersion !== "string" || !versionPattern.test(eveVersion)) {
    throw new Error(`invalid eve release version: ${String(eveVersion)}`);
  }
  if (operator !== ">=" && operator !== ">") {
    throw new Error(`unsupported eve requirement operator: ${String(operator)}`);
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
    item.meta.eve.requires = `${operator}${eveVersion}`;
  }
  return registry;
}

export async function applyStagedRegistryOutputRequirements(paths = {}) {
  const resolvedOutputDir = paths.outputDir ?? registryOutputDir;
  const resolvedRequirementsPath = paths.requirementsPath ?? requirementsPath;
  const resolvedEvePackagePath = paths.packagePath ?? evePackagePath;

  try {
    await stat(resolvedRequirementsPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  const builtRegistryPath = join(resolvedOutputDir, "registry.json");
  const [registryText, requirementsText, packageText] = await Promise.all([
    readFile(builtRegistryPath, "utf8"),
    readFile(resolvedRequirementsPath, "utf8"),
    readFile(resolvedEvePackagePath, "utf8"),
  ]);
  const requirements = JSON.parse(requirementsText);
  const eveVersion = JSON.parse(packageText).version;
  const builtRegistry = materializeRegistryRequirements(
    JSON.parse(registryText),
    requirements,
    eveVersion,
    ">",
  );

  const uniqueItems = [...new Set(requirements.items)];
  const builtItems = await Promise.all(
    uniqueItems.map(async (name) => {
      const itemPath = join(resolvedOutputDir, `${name}.json`);
      const item = JSON.parse(await readFile(itemPath, "utf8"));
      if (!isRecord(item) || !isRecord(item.meta) || !isRecord(item.meta.eve)) {
        throw new Error(`built registry item ${name} has no eve metadata`);
      }
      item.meta.eve.requires = `>${eveVersion}`;
      return { item, itemPath };
    }),
  );
  await Promise.all([
    writeFile(builtRegistryPath, `${JSON.stringify(builtRegistry, null, 2)}\n`),
    ...builtItems.map(({ item, itemPath }) =>
      writeFile(itemPath, `${JSON.stringify(item, null, 2)}\n`),
    ),
  ]);
}

export async function materializeRegistryReleaseRequirements(paths = {}) {
  const resolvedRegistryPath = paths.registryPath ?? registryPath;
  const resolvedRequirementsPath = paths.requirementsPath ?? requirementsPath;
  const resolvedEvePackagePath = paths.packagePath ?? evePackagePath;

  // An absent sidecar means this release has no registry requirements to stage.
  try {
    await stat(resolvedRequirementsPath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }

  const [registryText, requirementsText, packageText] = await Promise.all([
    readFile(resolvedRegistryPath, "utf8"),
    readFile(resolvedRequirementsPath, "utf8"),
    readFile(resolvedEvePackagePath, "utf8"),
  ]);
  const registry = materializeRegistryRequirements(
    JSON.parse(registryText),
    JSON.parse(requirementsText),
    JSON.parse(packageText).version,
  );
  await writeFile(resolvedRegistryPath, `${JSON.stringify(registry, null, 2)}\n`);
  // This sidecar is one-release intent, not a standing policy. Deleting it
  // makes the generated release PR consume the intent exactly once.
  await rm(resolvedRequirementsPath);
}

if (import.meta.main) {
  if (process.argv.includes("--output")) {
    await applyStagedRegistryOutputRequirements();
  } else {
    await materializeRegistryReleaseRequirements();
  }
}
