import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { CompileAgentResult } from "#compiler/compile-agent.js";
import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { parseTsConfigObject } from "#internal/application/tsconfig-dependencies.js";
import { authoredModuleConditions } from "#internal/authored-module-conditions.js";
import {
  findAuthoredPackageRoot,
  isAuthoredSourcePath,
} from "#internal/authored-package-boundary.js";
import { mapWithConcurrency } from "#shared/map-with-concurrency.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

const RECORD_KIND = "eve-inspect-cache-v3";
const FS_CLOCK_SKEW_MS = 50;
const GENERATED_ROOT_DIRECTORIES = new Set([
  ".devtools",
  ".eve",
  ".next",
  ".output",
  ".vercel",
  "node_modules",
]);
const DISCOVERED_ROOT_DIRECTORIES = new Set([
  "channels",
  "connections",
  "extensions",
  "hooks",
  "instructions",
  "instrumentation",
  "lib",
  "memory",
  "sandbox",
  "schedules",
  "skills",
  "subagents",
  "tools",
]);
const PROJECT_FILES = [
  "bun.lock",
  "bun.lockb",
  "jsconfig.json",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "yarn.lock",
];
const ACTIVE_TSCONFIG_FILES = ["tsconfig.json", "jsconfig.json"] as const;
const MAX_TSCONFIG_FILES = 32;
const MAX_TSCONFIG_DEPTH = 16;
const MAX_TSCONFIG_BYTES = 1_048_576;
const TRACKED_ENV = /^(?:EVE_|VERCEL|NODE_ENV$|NODE_OPTIONS$)/;
const ENV_ACCESS = /\bprocess\.env\b/g;
const LITERAL_ENV_ACCESS = /\bprocess\.env(?:\.([A-Za-z_$][\w$]*)|\[\s*(["'])([^"'\\]+)\2\s*\])/g;
const INDIRECT_ENV_ACCESS =
  /\bprocess\s*(?:\?\.|\[)|\{[^}]*\benv\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\b(?:from|require\()\s*["'](?:node:)?process["']/;

type Stamps = Record<string, string | null>;

interface InspectCacheRecord {
  readonly kind: typeof RECORD_KIND;
  readonly generator: string;
  readonly result: Pick<CompileAgentResult, "paths" | "project">;
  readonly roots: readonly string[];
  readonly tree: Stamps;
  readonly files: Stamps;
  readonly env: Stamps;
}

export function resolveInspectCachePath(appRoot: string): string {
  return join(appRoot, ".eve", "cache", "inspect.json");
}

export async function readCachedCompile(appRoot: string): Promise<CompileAgentResult | null> {
  try {
    const record = await readJson<InspectCacheRecord>(resolveInspectCachePath(appRoot));
    if (record.kind !== RECORD_KIND || record.generator !== (await generator())) return null;
    if (
      !Array.isArray(record.roots) ||
      !isStampMap(record.tree) ||
      !isStampMap(record.files) ||
      !isStampMap(record.env)
    ) {
      return null;
    }
    const { paths, project } = record.result;
    if (artifactPaths(paths).some((path) => record.files[path] == null)) return null;
    if (!same(record.env, hashEnv(Object.keys(record.env)))) return null;
    if (!same(record.files, await stampFiles(Object.keys(record.files)))) return null;
    if (!same(record.tree, await stampTrees(record.roots))) return null;
    const [manifest, metadata, { diagnostics }] = await Promise.all([
      readJson<CompileAgentResult["manifest"]>(paths.compiledManifestPath),
      readJson<CompileAgentResult["metadata"]>(paths.compileMetadataPath),
      readJson<Pick<CompileAgentResult, "diagnostics">>(paths.diagnosticsPath),
    ]);
    return { diagnostics, manifest, metadata, paths, project };
  } catch {
    return null;
  }
}

export async function writeCachedCompile(input: {
  readonly appRoot: string;
  readonly result: CompileAgentResult;
  readonly moduleIds: ReadonlySet<string>;
  readonly startedAtMs: number;
}): Promise<void> {
  try {
    const { diagnostics, manifest, metadata, paths, project } = input.result;
    if (metadata.status !== "ready") return;
    if (diagnostics.some(({ code }) => code === "compile/model-metadata-unavailable")) return;

    const sources = [...input.moduleIds]
      .map((moduleId) => moduleId.split("?")[0]!)
      .filter(isAuthoredSourcePath);
    const envNames = await literalEnvNames(sources);
    if (envNames === null) return;

    const tsConfigDeps = await resolveActiveTsConfigDependencies(project.appRoot);
    if (tsConfigDeps === null) return;

    const roots = [
      ...new Set([manifest, ...manifest.subagents.map(({ agent }) => agent)].flatMap(mountRoots)),
    ];
    const artifacts = artifactPaths(paths);
    const explicitFiles = [
      ...sources,
      ...artifacts,
      ...projectFiles(project.appRoot),
      ...tsConfigDeps,
      ...packageManifests([...roots, ...sources]),
    ];
    const [tree, files] = await Promise.all([stampTrees(roots), stampFiles(explicitFiles)]);
    if ([...sources, ...artifacts].some((path) => files[path] == null)) return;

    const artifactSet = new Set(artifacts);
    const editedDuringCompile = [...Object.entries(tree), ...Object.entries(files)].some(
      ([path, entryStamp]) => {
        if (artifactSet.has(path)) return false;
        const mtimeMs = modifiedAtMs(entryStamp);
        return mtimeMs !== undefined && mtimeMs > input.startedAtMs + FS_CLOCK_SKEW_MS;
      },
    );
    if (editedDuringCompile) return;

    const record: InspectCacheRecord = {
      kind: RECORD_KIND,
      generator: await generator(),
      result: { paths, project },
      roots,
      tree,
      files,
      env: hashEnv(envNames),
    };
    const recordPath = resolveInspectCachePath(input.appRoot);
    const temporaryPath = `${recordPath}.${process.pid}.tmp`;
    try {
      await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
      await writeFile(temporaryPath, JSON.stringify(record), { mode: 0o600 });
      await rename(temporaryPath, recordPath);
    } catch {
      await unlink(temporaryPath).catch(() => {});
    }
  } catch {}
}

function artifactPaths(paths: CompileAgentResult["paths"]): string[] {
  return [
    paths.compiledManifestPath,
    paths.compileMetadataPath,
    paths.diagnosticsPath,
    paths.discoveryManifestPath,
    paths.moduleMapPath,
  ];
}

function mountRoots(node: Pick<CompiledAgentManifest, "agentRoot" | "extensionMounts">): string[] {
  return [node.agentRoot, ...node.extensionMounts.map(({ sourceRoot }) => sourceRoot)];
}

async function generator(): Promise<string> {
  const ownPath = fileURLToPath(import.meta.url);
  return [
    resolveInstalledPackageInfo().version,
    await stampFile(ownPath),
    ...authoredModuleConditions(),
  ].join("\0");
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function stampFile(path: string): Promise<string | null> {
  const stats = await stat(path).catch(() => null);
  return stats?.isFile() === true ? `file:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : null;
}

async function stampOwnFile(path: string): Promise<string | null> {
  const stats = await lstat(path).catch(() => null);
  return stats?.isFile() === true ? `file:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : null;
}

async function stampSymlink(path: string): Promise<string | null> {
  const [stats, target] = await Promise.all([
    lstat(path).catch(() => null),
    readlink(path).catch(() => null),
  ]);
  return stats?.isSymbolicLink() === true && target !== null
    ? `link:${stats.mtimeMs}:${stats.ctimeMs}:${target}`
    : null;
}

async function stampFiles(paths: readonly string[]): Promise<Stamps> {
  const unique = [...new Set(paths)];
  const values = await Promise.all(unique.map(stampFile));
  return Object.fromEntries(unique.map((path, index) => [path, values[index]!]));
}

async function stampTrees(roots: readonly string[]): Promise<Stamps> {
  const stamps: Stamps = {};
  const walk = async (directory: string, depth: number): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          stamps[path] = await stampSymlink(path);
          return;
        }
        if (entry.isDirectory()) {
          if (depth === 0) {
            if (GENERATED_ROOT_DIRECTORIES.has(entry.name)) return;
            stamps[path] = "dir";
            if (!DISCOVERED_ROOT_DIRECTORIES.has(entry.name)) return;
          } else {
            stamps[path] = "dir";
          }
          await walk(path, depth + 1);
          return;
        }
        stamps[path] = await stampOwnFile(path);
      }),
    );
  };
  await Promise.all([...new Set(roots)].map((root) => walk(root, 0)));
  return stamps;
}

function projectFiles(appRoot: string): string[] {
  const files: string[] = [];
  for (let directory = appRoot; ; directory = dirname(directory)) {
    for (const name of PROJECT_FILES) files.push(join(directory, name));
    if (dirname(directory) === directory) return files;
  }
}

function packageManifests(paths: readonly string[]): string[] {
  return [...new Set(paths.map(dirname))].flatMap((directory) => {
    const packageRoot = findAuthoredPackageRoot(directory);
    return packageRoot === undefined ? [] : [join(packageRoot, "package.json")];
  });
}

async function resolveActiveTsConfigDependencies(appRoot: string): Promise<string[] | null> {
  const activeConfig = await findActiveTsConfig(appRoot);
  if (activeConfig === undefined) return [];

  const realWorkspaceRoot = await resolveAllowedWorkspaceRoot(appRoot);
  if (realWorkspaceRoot === null) return null;

  const resolvedPaths = new Set<string>();
  const visitedRealPaths = new Set<string>();

  const visit = async (
    configPath: string,
    allowedPackageRoot: string | null,
    depth: number,
  ): Promise<boolean> => {
    if (depth > MAX_TSCONFIG_DEPTH || resolvedPaths.size >= MAX_TSCONFIG_FILES) return false;

    const stats = await stat(configPath).catch(() => null);
    if (stats === null || !stats.isFile() || stats.size > MAX_TSCONFIG_BYTES) return false;

    const realConfigPath = await realpath(configPath).catch(() => null);
    if (realConfigPath === null) return false;
    const withinAllowedRoot =
      isPathInsideOrEqual(realConfigPath, realWorkspaceRoot) ||
      (allowedPackageRoot !== null && isPathInsideOrEqual(realConfigPath, allowedPackageRoot));
    if (!withinAllowedRoot) return false;

    if (visitedRealPaths.has(realConfigPath)) {
      resolvedPaths.add(configPath);
      return true;
    }

    const source = await readFile(realConfigPath, "utf8").catch(() => null);
    if (source === null) return false;
    const parsed = parseTsConfigObject(source);
    if (parsed === undefined) return false;

    visitedRealPaths.add(realConfigPath);
    resolvedPaths.add(configPath);

    for (const specifier of extractExtendsSpecifiers(parsed)) {
      const target = await resolveExtendsTarget({
        allowedPackageRoot,
        configPath: realConfigPath,
        extendsSpecifier: specifier,
      });
      if (target === null) return false;
      if (!(await visit(target.configPath, target.allowedPackageRoot, depth + 1))) return false;
    }
    return true;
  };

  return (await visit(activeConfig, null, 0)) ? [...resolvedPaths] : null;
}

async function findActiveTsConfig(appRoot: string): Promise<string | undefined> {
  for (const fileName of ACTIVE_TSCONFIG_FILES) {
    const candidate = join(appRoot, fileName);
    if ((await lstat(candidate).catch(() => null)) !== null) return candidate;
  }
  return undefined;
}

async function resolveAllowedWorkspaceRoot(appRoot: string): Promise<string | null> {
  for (let directory = resolve(appRoot); ; directory = dirname(directory)) {
    const [hasWorkspace, hasGit] = await Promise.all([
      lstat(join(directory, "pnpm-workspace.yaml")).catch(() => null),
      lstat(join(directory, ".git")).catch(() => null),
    ]);
    if (hasWorkspace !== null || hasGit !== null) {
      return await realpath(directory).catch(() => null);
    }
    if (dirname(directory) === directory) {
      return await realpath(appRoot).catch(() => null);
    }
  }
}

function extractExtendsSpecifiers(parsed: Record<string, unknown>): string[] {
  const value = parsed.extends;
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

async function resolveExtendsTarget(input: {
  readonly allowedPackageRoot: string | null;
  readonly configPath: string;
  readonly extendsSpecifier: string;
}): Promise<{ readonly allowedPackageRoot: string | null; readonly configPath: string } | null> {
  if (isTsConfigFilePath(input.extendsSpecifier)) {
    const resolved = resolve(dirname(input.configPath), input.extendsSpecifier);
    const candidates = resolved.endsWith(".json")
      ? [resolved]
      : [resolved, `${resolved}.json`, join(resolved, "tsconfig.json")];
    for (const candidate of candidates) {
      const stats = await stat(candidate).catch(() => null);
      if (stats === null) continue;
      if (stats.isDirectory()) continue;
      return stats.isFile()
        ? { allowedPackageRoot: input.allowedPackageRoot, configPath: candidate }
        : null;
    }
    return null;
  }

  const packageName = packageNameFromSpecifier(input.extendsSpecifier);
  if (packageName === null) return null;

  const candidates = input.extendsSpecifier.endsWith(".json")
    ? [input.extendsSpecifier]
    : [
        input.extendsSpecifier,
        `${input.extendsSpecifier}.json`,
        `${input.extendsSpecifier}/tsconfig.json`,
      ];
  const resolver = createRequire(input.configPath);
  for (const candidate of candidates) {
    let resolvedPath: string;
    try {
      resolvedPath = resolver.resolve(candidate);
    } catch {
      continue;
    }
    const packageDir = findNodeModulesPackageDir(resolvedPath, packageName);
    if (packageDir === null) {
      return { allowedPackageRoot: null, configPath: resolvedPath };
    }
    const realPackageDir = await realpath(packageDir).catch(() => null);
    if (realPackageDir === null) return null;
    return { allowedPackageRoot: realPackageDir, configPath: resolvedPath };
  }
  return null;
}

function isTsConfigFilePath(specifier: string): boolean {
  return specifier.startsWith(".") || isAbsolute(specifier) || /^[A-Za-z]:[\\/]/.test(specifier);
}

function packageNameFromSpecifier(specifier: string): string | null {
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return parts.length >= 2 && parts[0]!.length > 1 && parts[1]!.length > 0
      ? `${parts[0]}/${parts[1]}`
      : null;
  }
  return parts[0]!.length > 0 ? parts[0]! : null;
}

function findNodeModulesPackageDir(resolvedPath: string, packageName: string): string | null {
  const normalized = resolvedPath.replaceAll("\\", "/");
  const marker = `/node_modules/${packageName}`;
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return null;
  const end = index + marker.length;
  if (end < normalized.length && normalized[end] !== "/") return null;
  return resolvedPath.slice(0, end);
}

async function literalEnvNames(sources: readonly string[]): Promise<string[] | null> {
  const texts = await mapWithConcurrency(sources, 64, (path) =>
    readFile(path, "utf8").catch(() => null),
  );
  const names = new Set<string>();
  for (const text of texts) {
    if (text === null || INDIRECT_ENV_ACCESS.test(text)) return null;
    const literals = [...text.matchAll(LITERAL_ENV_ACCESS)];
    if (literals.length !== (text.match(ENV_ACCESS)?.length ?? 0)) return null;
    for (const literal of literals) names.add(literal[1] ?? literal[3]!);
  }
  return [...names];
}

function hashEnv(names: readonly string[]): Stamps {
  const tracked = Object.keys(process.env).filter((name) => TRACKED_ENV.test(name));
  return Object.fromEntries(
    [...new Set([...names, ...tracked])].map((name) => {
      const value = process.env[name];
      return [name, value === undefined ? null : createHash("sha256").update(value).digest("hex")];
    }),
  );
}

function modifiedAtMs(entryStamp: string | null): number | undefined {
  if (entryStamp === null || !entryStamp.startsWith("file:")) return undefined;
  const value = Number(entryStamp.split(":")[2]);
  return Number.isFinite(value) ? value : undefined;
}

function isStampMap(value: unknown): value is Stamps {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function same(expected: Stamps, actual: Stamps): boolean {
  const keys = Object.keys(expected);
  return (
    keys.length === Object.keys(actual).length &&
    keys.every((key) => Object.hasOwn(actual, key) && actual[key] === expected[key])
  );
}
