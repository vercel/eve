import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { canonicalizePath } from "#internal/bundler/extension-mount-plugin.js";
import { readNonEmptyString } from "#shared/guards.js";

export function tryResolveExtensionExternalDependency(
  dependency: string,
  searchRoots: readonly string[],
): string | undefined {
  for (const root of searchRoots) {
    const resolved = resolveDependencyEntry(
      dependency,
      join(canonicalizePath(root), "package.json"),
    );
    if (resolved !== undefined) {
      return resolved;
    }
  }
  return undefined;
}

function resolveDependencyEntry(dependency: string, anchor: string): string | undefined {
  const require = createRequire(anchor);
  try {
    const resolved = require.resolve(dependency);
    if (isAbsolute(resolved) && existsSync(resolved)) {
      return resolved;
    }
  } catch {}

  const packageJsonPath = require.resolve
    .paths(`${dependency}/package.json`)
    ?.map((searchPath) => join(searchPath, dependency, "package.json"))
    .find(existsSync);
  if (packageJsonPath === undefined) {
    return undefined;
  }

  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      exports?: unknown;
      main?: unknown;
      module?: unknown;
    };
    const packageRoot = dirname(packageJsonPath);
    const entry =
      resolveImportExport(pkg.exports) ??
      readNonEmptyString(pkg.module) ??
      readNonEmptyString(pkg.main);
    const resolvedEntry = entry === undefined ? undefined : resolve(packageRoot, entry);
    return resolvedEntry === undefined || resolvedEntry === packageRoot
      ? packageJsonPath
      : resolvedEntry;
  } catch {
    return undefined;
  }
}

function resolveImportExport(exports: unknown): string | undefined {
  if (typeof exports === "string") {
    return exports.length > 0 ? exports : undefined;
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
