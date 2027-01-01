import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const MAX_NPM_PACKAGE_NAME_LENGTH = 214;

export async function importInstalledEnginePackage<T>(input: {
  readonly appRoot: string;
  readonly packageName: string;
}): Promise<T> {
  const entrypointHref = await resolveInstalledEnginePackageEntrypointHref(input);
  return (await import(entrypointHref)) as T;
}

export async function importOptionalEnginePackage<T>(input: {
  readonly appRoot: string;
  readonly importModule: () => Promise<T>;
  readonly missingMessage: string;
  readonly packageName: string;
}): Promise<T> {
  try {
    return await input.importModule();
  } catch (importError) {
    try {
      return await importInstalledEnginePackage<T>(input);
    } catch (installedImportError) {
      throw new Error(input.missingMessage, {
        cause: new AggregateError([importError, installedImportError]),
      });
    }
  }
}

export async function resolveInstalledEnginePackageEntrypointHref(input: {
  readonly appRoot: string;
  readonly packageName: string;
}): Promise<string> {
  assertValidPackageName(input.packageName);
  const packageRoot = resolve(findInstalledPackageRoot(input));
  const packageJsonPath = join(packageRoot, "package.json");
  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
    readonly exports?: unknown;
    readonly main?: unknown;
    readonly module?: unknown;
  };
  const entry = resolvePackageEntryPoint(packageJson);
  if (entry.includes("\0") || isAbsolute(entry)) {
    throw new Error(`Invalid absolute entrypoint for optional package "${input.packageName}".`);
  }
  const resolvedEntry = resolve(packageRoot, entry);
  assertContainedEntry(packageRoot, resolvedEntry, input.packageName);
  const [realPackageRoot, realEntry] = await Promise.all([
    realpath(packageRoot),
    realpath(resolvedEntry),
  ]);
  assertContainedEntry(realPackageRoot, realEntry, input.packageName);
  return pathToFileURL(realEntry).href;
}

function assertContainedEntry(root: string, entry: string, packageName: string): void {
  const relativeEntry = relative(root, entry);
  if (
    relativeEntry === "" ||
    isAbsolute(relativeEntry) ||
    relativeEntry === ".." ||
    relativeEntry.startsWith(`..${sep}`)
  ) {
    throw new Error(`Entrypoint for optional package "${packageName}" escapes the package root.`);
  }
}

function assertValidPackageName(packageName: string): void {
  if (
    packageName.length === 0 ||
    packageName.length > MAX_NPM_PACKAGE_NAME_LENGTH ||
    !NPM_PACKAGE_NAME_PATTERN.test(packageName) ||
    packageName.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid optional package name "${packageName}".`);
  }
}

function findInstalledPackageRoot(input: {
  readonly appRoot: string;
  readonly packageName: string;
}): string {
  const packagePathSegments = input.packageName.split("/");
  const checkedPaths: string[] = [];
  let current = input.appRoot;

  for (;;) {
    const packageRoot = join(current, "node_modules", ...packagePathSegments);
    checkedPaths.push(packageRoot);
    if (existsSync(join(packageRoot, "package.json"))) {
      return packageRoot;
    }

    const parent = dirname(current);
    if (parent === current) {
      throw new Error(
        `Could not find installed optional dependency "${input.packageName}". Checked: ${checkedPaths.join(", ")}`,
      );
    }
    current = parent;
  }
}

function resolvePackageEntryPoint(packageJson: {
  readonly exports?: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
}): string {
  const dotExport = readDotExport(packageJson.exports);
  if (dotExport !== undefined) {
    return dotExport;
  }
  if (typeof packageJson.module === "string" && packageJson.module.length > 0) {
    return packageJson.module;
  }
  if (typeof packageJson.main === "string" && packageJson.main.length > 0) {
    return packageJson.main;
  }
  return "index.js";
}

function readDotExport(exportsValue: unknown): string | undefined {
  if (typeof exportsValue === "string" && exportsValue.length > 0) {
    return exportsValue;
  }
  if (typeof exportsValue !== "object" || exportsValue === null) {
    return undefined;
  }

  const dotExport =
    "." in exportsValue ? (exportsValue as { readonly ".": unknown })["."] : exportsValue;
  if (typeof dotExport === "string" && dotExport.length > 0) {
    return dotExport;
  }
  if (typeof dotExport !== "object" || dotExport === null) {
    return undefined;
  }

  const conditional = dotExport as { readonly import?: unknown; readonly default?: unknown };
  if (typeof conditional.import === "string" && conditional.import.length > 0) {
    return conditional.import;
  }
  if (typeof conditional.default === "string" && conditional.default.length > 0) {
    return conditional.default;
  }
  return undefined;
}
