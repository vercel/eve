import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { Plugin } from "rolldown";

import {
  isAuthoredSourcePath,
  isNativeNodeAddonPath,
  isNodeModulesPath,
  isPathImport,
} from "#internal/authored-package-boundary.js";
import { type FilterExpression, resolveIdFilter } from "#internal/bundler/filters.js";

const PATH_IMPORT_FILTER = /^(?:\.|\/|[A-Za-z]:[\\/])/;

export function createAuthoredRelativeExtensionResolverPlugin(input: {
  readonly authoredSourceOnly?: boolean;
  readonly extensions: readonly string[];
  readonly handlesInstalledModule?: (path: string) => boolean;
  readonly importerFilter?: FilterExpression;
}): Plugin {
  const isFile = createCachedFileProbe();

  return {
    name: "eve-authored-relative-extension-resolver",
    resolveId: {
      filter: resolveIdFilter(PATH_IMPORT_FILTER, input.importerFilter),
      handler(source: string, importer: string | undefined) {
        if (
          importer === undefined ||
          importer.startsWith("\0") ||
          !isPathImport(source) ||
          isNativeNodeAddonPath(source) ||
          (input.authoredSourceOnly === true &&
            !isAuthoredSourcePath(importer) &&
            input.handlesInstalledModule?.(importer) !== true)
        ) {
          return undefined;
        }

        const candidate = isAbsolute(source) ? source : resolve(dirname(importer), source);
        const resolvedPath = resolveExistingImportPath(candidate, input.extensions, isFile);

        if (resolvedPath === undefined) {
          return undefined;
        }

        const id = isNodeModulesPath(resolvedPath) ? toRealModulePath(resolvedPath) : resolvedPath;
        const packageJsonPath = findPackageJsonPath(id, isFile);
        return packageJsonPath === undefined ? { id } : { id, packageJsonPath };
      },
    },
  };
}

function findPackageJsonPath(path: string, isFile: (path: string) => boolean): string | undefined {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    const candidate = join(directory, "package.json");

    if (isFile(candidate)) {
      return candidate;
    }

    if (dirname(directory) === directory) {
      return undefined;
    }
  }
}

function createCachedFileProbe(): (path: string) => boolean {
  const cache = new Map<string, boolean>();

  return (path) => {
    const cached = cache.get(path);

    if (cached !== undefined) {
      return cached;
    }

    let result = false;

    try {
      result = statSync(path).isFile();
    } catch {}

    cache.set(path, result);
    return result;
  };
}

function resolveExistingImportPath(
  path: string,
  extensions: readonly string[],
  isFile: (path: string) => boolean,
): string | undefined {
  if (isFile(path)) {
    return path;
  }

  for (const extension of extensions) {
    const candidate = `${path}${extension}`;

    if (isFile(candidate)) {
      return candidate;
    }
  }

  for (const extension of extensions) {
    const candidate = join(path, `index${extension}`);

    if (isFile(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

function toRealModulePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
