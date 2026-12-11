import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import type { Plugin } from "rolldown";

import { resolveInstalledPackageInfo, resolvePackageRoot } from "#internal/application/package.js";
import {
  overwriteAuthoredModuleCacheFile,
  touchAuthoredModuleCacheFile,
} from "#internal/authored-module-cache.js";
import { resolveAuthoredTsConfigPath } from "#internal/bundler/authored-plugins.js";
import type { RolldownOutputChunk } from "#internal/bundler/rolldown.js";
import { isInProcessCompile } from "#internal/in-process-compile-scope.js";

const CACHE_MANIFEST_VERSION = 1;
const CACHE_MANIFEST_SUFFIX = ".graph.json";

interface CachedInputDigest {
  readonly path: string;
  readonly sha256: string;
}

interface AuthoredModuleDiskCacheManifest {
  readonly entries: readonly (readonly [string, string])[];
  readonly externalFiles: readonly string[];
  readonly inputs: readonly CachedInputDigest[];
  readonly metadata?: string;
  readonly outputFiles: readonly string[];
  readonly packageJsonPresent: boolean;
  readonly tsconfigPath: string | null;
  readonly version: typeof CACHE_MANIFEST_VERSION;
}

export interface AuthoredModuleDiskCacheKeyInput {
  readonly appRoot: string;
  readonly entries: readonly (readonly [string, string])[];
  readonly externalDependencies: readonly string[];
  readonly kind: "graph" | "single";
  readonly packageRoot: string;
  readonly sourcemap: false | "inline";
}

export interface AuthoredModuleDiskCacheHit {
  readonly entryPaths: ReadonlyMap<string, string>;
  readonly metadata?: string;
}

export function computeAuthoredModuleCacheKey(input: AuthoredModuleDiskCacheKeyInput): string {
  const hash = createHash("sha256");
  hash.update(`v${CACHE_MANIFEST_VERSION}\0`);
  hash.update(`${input.kind}\0`);
  hash.update(`${resolveInstalledPackageInfo().version}\0`);
  hash.update(`${resolvePackageRoot()}\0`);
  hash.update(`${input.packageRoot}\0`);
  hash.update(`${input.appRoot}\0`);
  hash.update(`${isInProcessCompile() ? "in-process" : "build"}\0`);
  hash.update(`${String(input.sourcemap)}\0`);
  hash.update(`${process.env.NODE_ENV ?? ""}\0`);
  for (const dep of input.externalDependencies) {
    hash.update(`ext:${dep}\0`);
  }
  for (const [name, modulePath] of input.entries) {
    hash.update(`entry:${name}=${modulePath}\0`);
  }
  return hash.digest("hex").slice(0, 32);
}

export async function readAuthoredModuleDiskCache(input: {
  readonly cacheKey: string;
  readonly directoryPath: string;
  readonly packageRoot: string;
}): Promise<AuthoredModuleDiskCacheHit | undefined> {
  const manifestFileName = `${input.cacheKey}${CACHE_MANIFEST_SUFFIX}`;
  const manifestPath = join(input.directoryPath, manifestFileName);
  let manifest: AuthoredModuleDiskCacheManifest;
  try {
    const raw = await readFile(manifestPath, "utf8");
    const parsed = parseManifest(JSON.parse(raw));
    if (parsed === undefined) return undefined;
    manifest = parsed;
  } catch {
    return undefined;
  }

  const currentTsConfig = resolveAuthoredTsConfigPath(input.packageRoot);
  if ((currentTsConfig === false ? null : currentTsConfig) !== manifest.tsconfigPath) {
    return undefined;
  }
  if (!manifest.packageJsonPresent && existsSync(join(input.packageRoot, "package.json"))) {
    return undefined;
  }

  try {
    const [inputsOk, externalsOk] = await Promise.all([
      verifyInputDigests(manifest.inputs),
      verifyExternalFiles(manifest.externalFiles),
    ]);
    if (!inputsOk || !externalsOk) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  for (const fileName of manifest.outputFiles) {
    if (!touchAuthoredModuleCacheFile(input.directoryPath, fileName)) {
      return undefined;
    }
  }
  if (!touchAuthoredModuleCacheFile(input.directoryPath, manifestFileName)) {
    return undefined;
  }

  const entryPaths = new Map<string, string>();
  for (const [sourcePath, fileName] of manifest.entries) {
    entryPaths.set(sourcePath, join(input.directoryPath, fileName));
  }
  return {
    entryPaths,
    ...(manifest.metadata !== undefined && { metadata: manifest.metadata }),
  };
}

export interface AuthoredModuleInputTracker {
  readonly cacheable: () => boolean;
  readonly loadedPaths: ReadonlySet<string>;
  readonly plugin: Plugin;
}

export function createAuthoredModuleInputTracker(): AuthoredModuleInputTracker {
  const loadedPaths = new Set<string>();
  let isCacheable = true;
  return {
    cacheable: () => isCacheable,
    loadedPaths,
    plugin: {
      name: "eve-authored-disk-cache-tracker",
      moduleParsed(info) {
        if (info.id.startsWith("\0") || info.id === "rolldown:runtime") return;
        if (info.id.includes("?") || !isAbsolute(info.id)) {
          isCacheable = false;
          return;
        }
        loadedPaths.add(resolve(info.id));
      },
    },
  };
}

export async function writeAuthoredModuleDiskCache(input: {
  readonly cacheKey: string;
  readonly chunks: readonly RolldownOutputChunk[];
  readonly directoryPath: string;
  readonly entries: readonly (readonly [string, string])[];
  readonly metadata?: string;
  readonly outputFiles: readonly string[];
  readonly packageRoot: string;
  readonly tracker: AuthoredModuleInputTracker;
}): Promise<void> {
  if (!input.tracker.cacheable()) return;
  const inputPaths = new Set<string>(input.tracker.loadedPaths);
  const externalFiles = new Set<string>();
  for (const chunk of input.chunks) {
    for (const moduleId of Object.keys(chunk.modules)) {
      if (moduleId.startsWith("\0") || moduleId === "rolldown:runtime") continue;
      if (moduleId.includes("?") || !isAbsolute(moduleId)) return;
      inputPaths.add(resolve(moduleId));
    }
    for (const specifier of [...chunk.imports, ...chunk.dynamicImports]) {
      if (isAbsolute(specifier)) {
        externalFiles.add(specifier);
      }
    }
  }

  const packageJsonPath = join(input.packageRoot, "package.json");
  const packageJsonPresent = existsSync(packageJsonPath);
  if (packageJsonPresent) {
    inputPaths.add(packageJsonPath);
  }
  const resolvedTsConfig = resolveAuthoredTsConfigPath(input.packageRoot);
  const tsconfigPath = resolvedTsConfig === false ? null : resolvedTsConfig;
  if (tsconfigPath !== null) {
    inputPaths.add(tsconfigPath);
  }

  let inputs: CachedInputDigest[];
  try {
    inputs = await Promise.all(
      [...inputPaths].sort().map(async (path) => ({
        path,
        sha256: sha256Buffer(await readFile(path)),
      })),
    );
  } catch {
    return;
  }

  const manifest: AuthoredModuleDiskCacheManifest = {
    entries: input.entries,
    externalFiles: [...externalFiles].sort(),
    inputs,
    ...(input.metadata !== undefined && { metadata: input.metadata }),
    outputFiles: input.outputFiles,
    packageJsonPresent,
    tsconfigPath,
    version: CACHE_MANIFEST_VERSION,
  };
  try {
    overwriteAuthoredModuleCacheFile(
      input.directoryPath,
      `${input.cacheKey}${CACHE_MANIFEST_SUFFIX}`,
      JSON.stringify(manifest),
    );
  } catch {}
}

function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function verifyInputDigests(inputs: readonly CachedInputDigest[]): Promise<boolean> {
  const results = await Promise.all(
    inputs.map(async (entry) => {
      try {
        return sha256Buffer(await readFile(entry.path)) === entry.sha256;
      } catch {
        return false;
      }
    }),
  );
  return results.every(Boolean);
}

async function verifyExternalFiles(paths: readonly string[]): Promise<boolean> {
  if (paths.length === 0) return true;
  const results = await Promise.all(
    paths.map(async (path) => {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    }),
  );
  return results.every(Boolean);
}

function parseManifest(value: unknown): AuthoredModuleDiskCacheManifest | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== CACHE_MANIFEST_VERSION ||
    typeof record.packageJsonPresent !== "boolean" ||
    (record.tsconfigPath !== null && typeof record.tsconfigPath !== "string") ||
    (record.metadata !== undefined && typeof record.metadata !== "string") ||
    !Array.isArray(record.entries) ||
    !Array.isArray(record.externalFiles) ||
    !Array.isArray(record.inputs) ||
    !Array.isArray(record.outputFiles)
  ) {
    return undefined;
  }
  const entries: [string, string][] = [];
  for (const item of record.entries) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== "string" ||
      typeof item[1] !== "string"
    ) {
      return undefined;
    }
    entries.push([item[0], item[1]]);
  }
  const externalFiles: string[] = [];
  for (const item of record.externalFiles) {
    if (typeof item !== "string") return undefined;
    externalFiles.push(item);
  }
  const outputFiles: string[] = [];
  for (const item of record.outputFiles) {
    if (typeof item !== "string") return undefined;
    outputFiles.push(item);
  }
  const inputs: CachedInputDigest[] = [];
  for (const item of record.inputs) {
    if (typeof item !== "object" || item === null) return undefined;
    const entry = item as Record<string, unknown>;
    if (typeof entry.path !== "string" || typeof entry.sha256 !== "string") {
      return undefined;
    }
    inputs.push({ path: entry.path, sha256: entry.sha256 });
  }
  return {
    entries,
    externalFiles,
    inputs,
    ...(record.metadata !== undefined && { metadata: record.metadata }),
    outputFiles,
    packageJsonPresent: record.packageJsonPresent,
    tsconfigPath: record.tsconfigPath,
    version: CACHE_MANIFEST_VERSION,
  };
}
