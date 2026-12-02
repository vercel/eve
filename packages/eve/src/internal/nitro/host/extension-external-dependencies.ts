import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

interface ExtensionExternalDependencyMount {
  readonly externalDependencies: readonly string[];
  readonly sourceRoot: string;
}

export function resolveExtensionExternalDependencyPaths(
  mounts: readonly ExtensionExternalDependencyMount[],
  options?: { readonly appRoot?: string },
): Record<string, string> {
  const resolvedPaths: Record<string, string> = {};
  for (const [dependency, sourceRoots] of collectDependencySourceRoots(mounts)) {
    const resolved = tryResolveExtensionExternalDependency(dependency, {
      appRoot: options?.appRoot,
      sourceRoots,
    });
    if (resolved === undefined) {
      throw new Error(
        `Cannot resolve extension external dependency "${dependency}" from its mounted extension package.`,
      );
    }
    resolvedPaths[dependency] = resolved;
  }
  return resolvedPaths;
}

export function tryResolveExtensionExternalDependency(
  dependency: string,
  input: { readonly appRoot?: string; readonly sourceRoots: readonly string[] },
): string | undefined {
  const anchors = input.sourceRoots.map((sourceRoot) =>
    join(safeRealpath(sourceRoot), "_manifest.json"),
  );
  if (input.appRoot !== undefined) {
    anchors.push(join(safeRealpath(input.appRoot), "package.json"));
  }
  for (const anchor of anchors) {
    try {
      return resolveDependencyEntry(dependency, anchor);
    } catch {}
  }
  return undefined;
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function resolveDependencyEntry(dependency: string, anchor: string): string {
  const require = createRequire(anchor);
  try {
    return require.resolve(dependency);
  } catch (error) {
    const packageJsonPath = require.resolve
      .paths(dependency)
      ?.map((searchPath) => join(searchPath, dependency, "package.json"))
      .find(existsSync);
    if (packageJsonPath === undefined) {
      throw error;
    }

    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      exports?: unknown;
      main?: unknown;
      module?: unknown;
    };
    const entry =
      resolveImportExport(pkg.exports) ?? stringValue(pkg.module) ?? stringValue(pkg.main);
    if (entry === undefined) {
      throw error;
    }
    return resolve(dirname(packageJsonPath), entry);
  }
}

function resolveImportExport(exports: unknown): string | undefined {
  if (typeof exports === "string") {
    return exports;
  }
  if (Array.isArray(exports)) {
    return exports.map(resolveImportExport).find((entry) => entry !== undefined);
  }
  if (exports === null || typeof exports !== "object") {
    return undefined;
  }

  const conditions = exports as Record<string, unknown>;
  if ("." in conditions) {
    return resolveImportExport(conditions["."]);
  }
  for (const condition of ["node", "import", "default"]) {
    const entry = resolveImportExport(conditions[condition]);
    if (entry !== undefined) {
      return entry;
    }
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function collectDependencySourceRoots(
  mounts: readonly ExtensionExternalDependencyMount[],
): Map<string, string[]> {
  const dependencySourceRoots = new Map<string, string[]>();
  for (const mount of mounts) {
    for (const dependency of mount.externalDependencies) {
      const sourceRoots = dependencySourceRoots.get(dependency) ?? [];
      sourceRoots.push(mount.sourceRoot);
      dependencySourceRoots.set(dependency, sourceRoots);
    }
  }
  return dependencySourceRoots;
}
