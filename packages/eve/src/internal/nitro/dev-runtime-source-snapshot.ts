import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { cp, lstat, mkdir, readlink, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import {
  parseTsConfigObject,
  readTextFileIfExists,
  resolveTsConfigDependencyPaths,
} from "#internal/application/tsconfig-dependencies.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

const DEV_RUNTIME_SOURCE_DIRECTORY = "source";
const DEV_RUNTIME_SOURCE_COPY_MODE = fsConstants.COPYFILE_FICLONE;

const SOURCE_ROOT_MARKER_NAMES = [".git", "pnpm-workspace.yaml"] as const;
const WORKSPACE_METADATA_FILE_NAMES = [
  "package.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
] as const;
const PACKAGE_DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export class DevelopmentRuntimeSourceSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevelopmentRuntimeSourceSnapshotError";
  }
}

export interface DevelopmentSourceSnapshotView {
  readonly appRoot: string;
  readonly runtimeAppRoot: string;
  readonly snapshotRoot: string;
  readonly snapshotSourceRoot: string;
  readonly sourceRoot: string;
  readonly watchPaths: readonly string[];
}

interface SourceSnapshotDependencyMount {
  readonly mountPath: string;
  readonly sourceKind: "installed" | "workspace";
  readonly sourcePath: string;
}

interface SourceSnapshotDiscovery {
  readonly copyFiles: readonly string[];
  readonly dependencyMounts: readonly SourceSnapshotDependencyMount[];
  readonly localRoots: readonly string[];
  readonly tsconfigPaths: readonly string[];
  readonly watchPaths: readonly string[];
}

interface SourceSnapshotDiscoveryState {
  readonly appRoot: string;
  readonly copyFiles: Set<string>;
  readonly dependencyMountsByPath: Map<string, SourceSnapshotDependencyMount>;
  readonly localRootsToProcess: string[];
  readonly processedLocalRoots: Set<string>;
  readonly sourceRoot: string;
  readonly tsconfigPaths: Set<string>;
}

export async function stageDevelopmentSourceSnapshot(input: {
  readonly appRoot: string;
  readonly authoredSourceRoots?: readonly string[];
  readonly snapshotRoot: string;
}): Promise<DevelopmentSourceSnapshotView> {
  const appRoot = resolve(input.appRoot);
  const snapshotRoot = resolve(input.snapshotRoot);
  const snapshotSourceRoot = join(snapshotRoot, DEV_RUNTIME_SOURCE_DIRECTORY);
  const sourceRoot = resolveDevelopmentSourceRoot(appRoot);
  const discovery = await discoverSourceSnapshot({
    appRoot,
    authoredSourceRoots: input.authoredSourceRoots ?? [],
    sourceRoot,
  });
  const runtimeAppRoot = toSnapshotPath({ snapshotSourceRoot, sourcePath: appRoot, sourceRoot });

  await mkdir(snapshotSourceRoot, { recursive: true });

  for (const sourcePath of discovery.copyFiles) {
    await copySnapshotFile({ snapshotSourceRoot, sourcePath, sourceRoot });
  }

  for (const dependencyMount of discovery.dependencyMounts) {
    const mountPath = toSnapshotPath({
      snapshotSourceRoot,
      sourcePath: dependencyMount.mountPath,
      sourceRoot,
    });
    await mkdir(dirname(mountPath), { recursive: true });
    await symlink(dependencyMount.sourcePath, mountPath, "junction");
  }

  await ensureRuntimePackageJson(runtimeAppRoot);

  return {
    appRoot,
    runtimeAppRoot,
    snapshotRoot,
    snapshotSourceRoot,
    sourceRoot,
    watchPaths: discovery.watchPaths,
  };
}

export async function resolveDevelopmentSourceSnapshotWatchPaths(
  appRoot: string,
): Promise<string[]> {
  const resolvedAppRoot = resolve(appRoot);
  const discovery = await discoverSourceSnapshot({
    appRoot: resolvedAppRoot,
    authoredSourceRoots: [],
    sourceRoot: resolveDevelopmentSourceRoot(resolvedAppRoot),
  });

  return [...discovery.watchPaths];
}

export function toDevelopmentSourceSnapshotPath(input: {
  readonly snapshotSourceRoot: string;
  readonly sourcePath: string;
  readonly sourceRoot: string;
}): string {
  return toSnapshotPath(input);
}

export function resolveDevelopmentSourceRoot(appRoot: string): string {
  let currentDirectory = resolve(appRoot);

  while (true) {
    if (
      SOURCE_ROOT_MARKER_NAMES.some((markerName) =>
        existsSync(join(currentDirectory, markerName)),
      ) ||
      isWorkspaceManifestRoot(currentDirectory)
    ) {
      return currentDirectory;
    }

    const parentDirectory = dirname(currentDirectory);

    if (parentDirectory === currentDirectory) {
      return resolve(appRoot);
    }

    currentDirectory = parentDirectory;
  }
}

export function isAuthoredSourcePath(path: string, sourceRoot: string): boolean {
  if (!isPathInsideOrEqual(path, sourceRoot)) {
    return false;
  }

  return !relative(sourceRoot, path).split(/[\\/]/).includes("node_modules");
}

async function discoverSourceSnapshot(input: {
  readonly appRoot: string;
  readonly authoredSourceRoots: readonly string[];
  readonly sourceRoot: string;
}): Promise<SourceSnapshotDiscovery> {
  const state: SourceSnapshotDiscoveryState = {
    appRoot: input.appRoot,
    copyFiles: new Set(),
    dependencyMountsByPath: new Map(),
    localRootsToProcess: [input.appRoot],
    processedLocalRoots: new Set(),
    sourceRoot: input.sourceRoot,
    tsconfigPaths: new Set(),
  };

  const appPackageJsonPath = join(input.appRoot, "package.json");
  if (existsSync(appPackageJsonPath)) {
    state.copyFiles.add(appPackageJsonPath);
  }
  for (const authoredSourceRoot of input.authoredSourceRoots) {
    await enqueueAuthoredSourceRoot(state, authoredSourceRoot);
  }

  while (state.localRootsToProcess.length > 0) {
    const localRoot = state.localRootsToProcess.shift();

    if (localRoot === undefined) {
      continue;
    }

    const resolvedLocalRoot = resolve(localRoot);

    if (
      state.processedLocalRoots.has(resolvedLocalRoot) ||
      !isAuthoredSourcePath(resolvedLocalRoot, state.sourceRoot)
    ) {
      continue;
    }

    state.processedLocalRoots.add(resolvedLocalRoot);

    await addTsConfigDependenciesForRoot(state, resolvedLocalRoot);
    await addDependencyMountsForRoot(state, resolvedLocalRoot);
  }

  const copyFiles = sortedPaths(
    [...state.copyFiles].filter((path) => isPathInsideOrEqual(path, state.sourceRoot)),
  );
  const tsconfigPaths = sortedPaths(
    [...state.tsconfigPaths].filter((path) => isPathInsideOrEqual(path, state.sourceRoot)),
  );
  const dependencyMounts = [...state.dependencyMountsByPath.values()].sort((left, right) =>
    left.mountPath.localeCompare(right.mountPath),
  );
  const localRoots = [...state.processedLocalRoots];

  return {
    copyFiles,
    dependencyMounts,
    localRoots,
    tsconfigPaths,
    watchPaths: createWatchPaths({
      appRoot: state.appRoot,
      copyFiles,
      dependencyMounts,
      localRoots,
      sourceRoot: state.sourceRoot,
      tsconfigPaths,
    }),
  };
}

async function copySnapshotFile(input: {
  readonly snapshotSourceRoot: string;
  readonly sourcePath: string;
  readonly sourceRoot: string;
}): Promise<void> {
  if (!existsSync(input.sourcePath)) {
    return;
  }

  const targetPath = toSnapshotPath({
    snapshotSourceRoot: input.snapshotSourceRoot,
    sourcePath: input.sourcePath,
    sourceRoot: input.sourceRoot,
  });

  try {
    await mkdir(dirname(targetPath), { recursive: true });
    await cp(input.sourcePath, targetPath, {
      mode: DEV_RUNTIME_SOURCE_COPY_MODE,
      recursive: true,
    });
  } catch (error) {
    throw new DevelopmentRuntimeSourceSnapshotError(
      `Failed to copy development runtime source snapshot path "${input.sourcePath}" to "${targetPath}": ${toErrorMessage(error)}`,
    );
  }
}

async function ensureRuntimePackageJson(runtimeAppRoot: string): Promise<void> {
  const runtimePackageJsonPath = join(runtimeAppRoot, "package.json");

  if (existsSync(runtimePackageJsonPath)) {
    return;
  }

  await mkdir(runtimeAppRoot, { recursive: true });
  await writeFile(
    runtimePackageJsonPath,
    `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
  );
}

async function enqueueAuthoredSourceRoot(
  state: SourceSnapshotDiscoveryState,
  authoredSourceRoot: string,
): Promise<void> {
  const resolvedRoot = resolve(authoredSourceRoot);

  if (!isAuthoredSourcePath(resolvedRoot, state.sourceRoot)) {
    return;
  }

  enqueueLocalRoot(
    state,
    (await resolveNearestPackageRoot(resolvedRoot, state.sourceRoot)) ?? resolvedRoot,
  );
}

async function addTsConfigDependenciesForRoot(
  state: SourceSnapshotDiscoveryState,
  packageRoot: string,
): Promise<void> {
  for (const tsconfigPath of await resolveTsConfigDependencyPaths(packageRoot)) {
    if (!isPathInsideOrEqual(tsconfigPath, state.sourceRoot)) {
      continue;
    }

    state.tsconfigPaths.add(tsconfigPath);

    for (const localRoot of await resolveLocalTsConfigPathTargetRoots({
      configPath: tsconfigPath,
      sourceRoot: state.sourceRoot,
    })) {
      enqueueLocalRoot(state, localRoot);
    }
  }
}

async function addDependencyMountsForRoot(
  state: SourceSnapshotDiscoveryState,
  packageRoot: string,
): Promise<void> {
  const declarationRoot =
    (await resolveNearestPackageRoot(packageRoot, state.sourceRoot)) ?? packageRoot;

  for (const dependencyName of await readPackageDependencyNames(declarationRoot)) {
    for (const nodeModulesRoot of listAncestorNodeModulesRoots(packageRoot, state.sourceRoot)) {
      await addDependencyMount(
        state,
        join(nodeModulesRoot, "node_modules", ...dependencyName.split("/")),
      );
    }
  }
}

async function addDependencyMount(
  state: SourceSnapshotDiscoveryState,
  mountPath: string,
): Promise<void> {
  let mountStats: Awaited<ReturnType<typeof lstat>>;

  try {
    mountStats = await lstat(mountPath);
  } catch {
    return;
  }

  if (!mountStats.isDirectory() && !mountStats.isSymbolicLink()) {
    return;
  }

  const sourcePathCandidates = await resolveDependencySourcePathCandidates(mountPath);
  const workspaceSourcePath = sourcePathCandidates.find((candidate) =>
    isAuthoredSourcePath(candidate, state.sourceRoot),
  );

  if (workspaceSourcePath !== undefined) {
    const packageRoot = await resolveNearestPackageRoot(workspaceSourcePath, state.sourceRoot);

    if (packageRoot === undefined) {
      return;
    }

    enqueueLocalRoot(state, packageRoot);
    state.dependencyMountsByPath.set(resolve(mountPath), {
      mountPath: resolve(mountPath),
      sourceKind: "workspace",
      sourcePath: packageRoot,
    });
    return;
  }

  const installedSourcePath = sourcePathCandidates.find((candidate) => existsSync(candidate));

  if (installedSourcePath === undefined) {
    return;
  }

  state.dependencyMountsByPath.set(resolve(mountPath), {
    mountPath: resolve(mountPath),
    sourceKind: "installed",
    sourcePath: installedSourcePath,
  });
}

async function resolveDependencySourcePathCandidates(mountPath: string): Promise<string[]> {
  const candidates = new Set<string>();

  try {
    candidates.add(resolve(dirname(mountPath), await readlink(mountPath)));
  } catch {}

  try {
    candidates.add(await realpath(mountPath));
  } catch {}

  return [...candidates];
}

function enqueueLocalRoot(state: SourceSnapshotDiscoveryState, localRoot: string): void {
  const resolvedLocalRoot = resolve(localRoot);

  if (
    state.processedLocalRoots.has(resolvedLocalRoot) ||
    state.localRootsToProcess.includes(resolvedLocalRoot) ||
    !isAuthoredSourcePath(resolvedLocalRoot, state.sourceRoot)
  ) {
    return;
  }

  state.localRootsToProcess.push(resolvedLocalRoot);
}

async function resolveNearestPackageRoot(
  path: string,
  sourceRoot: string,
): Promise<string | undefined> {
  let currentDirectory = resolve(path);

  try {
    if (!(await lstat(currentDirectory)).isDirectory()) {
      currentDirectory = dirname(currentDirectory);
    }
  } catch {
    currentDirectory = dirname(currentDirectory);
  }

  while (isAuthoredSourcePath(currentDirectory, sourceRoot)) {
    if (existsSync(join(currentDirectory, "package.json"))) {
      return currentDirectory;
    }

    const parentDirectory = dirname(currentDirectory);

    if (parentDirectory === currentDirectory) {
      return undefined;
    }

    currentDirectory = parentDirectory;
  }

  return undefined;
}

async function resolveLocalTsConfigPathTargetRoots(input: {
  readonly configPath: string;
  readonly sourceRoot: string;
}): Promise<string[]> {
  const source = await readTextFileIfExists(input.configPath);

  if (source === undefined) {
    return [];
  }

  const compilerOptions = asObjectRecord(parseTsConfigObject(source)?.compilerOptions);
  const paths = asObjectRecord(compilerOptions?.paths);

  if (compilerOptions === undefined || paths === undefined) {
    return [];
  }

  const baseDirectory =
    typeof compilerOptions.baseUrl === "string"
      ? resolve(dirname(input.configPath), compilerOptions.baseUrl)
      : dirname(input.configPath);
  const localRoots = new Set<string>();

  for (const targets of Object.values(paths)) {
    if (!Array.isArray(targets)) {
      continue;
    }

    for (const target of targets) {
      if (typeof target !== "string" || target.length === 0) {
        continue;
      }

      const localRoot = await resolveLocalTsConfigPathTargetRoot({
        baseDirectory,
        sourceRoot: input.sourceRoot,
        target,
      });

      if (localRoot !== undefined) {
        localRoots.add(localRoot);
      }
    }
  }

  return sortedPaths(localRoots);
}

async function resolveLocalTsConfigPathTargetRoot(input: {
  readonly baseDirectory: string;
  readonly sourceRoot: string;
  readonly target: string;
}): Promise<string | undefined> {
  const wildcardIndex = input.target.indexOf("*");
  const targetPrefix = wildcardIndex === -1 ? input.target : input.target.slice(0, wildcardIndex);

  if (targetPrefix.length === 0 || targetPrefix === "." || targetPrefix === "./") {
    return undefined;
  }

  const resolvedTarget = resolve(input.baseDirectory, targetPrefix);

  if (!isAuthoredSourcePath(resolvedTarget, input.sourceRoot)) {
    return undefined;
  }

  const existingTarget = await resolveExistingPathOrAncestor({
    path: resolvedTarget,
    stopDirectory: input.sourceRoot,
  });

  if (existingTarget === undefined) {
    return undefined;
  }

  const packageRoot = await resolveNearestPackageRoot(existingTarget, input.sourceRoot);

  if (packageRoot !== undefined && packageRoot !== input.sourceRoot) {
    return packageRoot;
  }

  if (wildcardIndex !== -1) {
    return undefined;
  }

  return existingTarget === input.sourceRoot ? undefined : existingTarget;
}

async function resolveExistingPathOrAncestor(input: {
  readonly path: string;
  readonly stopDirectory: string;
}): Promise<string | undefined> {
  let currentPath = resolve(input.path);

  while (isAuthoredSourcePath(currentPath, input.stopDirectory)) {
    if (existsSync(currentPath)) {
      return currentPath;
    }

    const parentPath = dirname(currentPath);

    if (parentPath === currentPath) {
      return undefined;
    }

    currentPath = parentPath;
  }

  return undefined;
}

function listAncestorNodeModulesRoots(packageRoot: string, sourceRoot: string): string[] {
  const boundary = resolve(sourceRoot);
  const roots = new Set<string>();
  let currentDirectory = resolve(packageRoot);

  while (isPathInsideOrEqual(currentDirectory, boundary)) {
    roots.add(currentDirectory);

    const parentDirectory = dirname(currentDirectory);

    if (parentDirectory === currentDirectory) {
      break;
    }

    currentDirectory = parentDirectory;
  }

  roots.add(resolve(packageRoot));
  roots.add(boundary);

  return [...roots];
}

function isWorkspaceManifestRoot(directory: string): boolean {
  const packageJsonPath = join(directory, "package.json");

  if (!existsSync(packageJsonPath)) {
    return false;
  }

  try {
    const packageJson = asObjectRecord(JSON.parse(readFileSync(packageJsonPath, "utf8")));
    return packageJson?.workspaces !== undefined;
  } catch {
    return false;
  }
}

async function readPackageDependencyNames(packageRoot: string): Promise<string[]> {
  const packageJsonSource = await readTextFileIfExists(join(packageRoot, "package.json"));

  if (packageJsonSource === undefined) {
    return [];
  }

  let packageJson: unknown;

  try {
    packageJson = JSON.parse(packageJsonSource);
  } catch {
    return [];
  }

  const record = asObjectRecord(packageJson);

  if (record === undefined) {
    return [];
  }

  const dependencyNames = new Set<string>();

  for (const fieldName of PACKAGE_DEPENDENCY_FIELDS) {
    const dependencies = asObjectRecord(record[fieldName]);

    if (dependencies === undefined) {
      continue;
    }

    for (const dependencyName of Object.keys(dependencies)) {
      dependencyNames.add(dependencyName);
    }
  }

  return sortedPaths(dependencyNames);
}

function createWatchPaths(input: {
  readonly appRoot: string;
  readonly copyFiles: readonly string[];
  readonly dependencyMounts: readonly SourceSnapshotDependencyMount[];
  readonly localRoots: readonly string[];
  readonly sourceRoot: string;
  readonly tsconfigPaths: readonly string[];
}): string[] {
  const watchPaths = new Set<string>([
    join(input.appRoot, "package.json"),
    ...input.copyFiles,
    ...input.tsconfigPaths,
  ]);

  for (const localRoot of input.localRoots) {
    if (localRoot !== input.appRoot) {
      watchPaths.add(localRoot);
    }
  }

  for (const mount of input.dependencyMounts) {
    if (mount.sourceKind === "workspace" && mount.sourcePath !== input.appRoot) {
      watchPaths.add(mount.sourcePath);
    }
  }

  if (input.sourceRoot !== input.appRoot) {
    for (const fileName of WORKSPACE_METADATA_FILE_NAMES) {
      const path = join(input.sourceRoot, fileName);

      if (existsSync(path)) {
        watchPaths.add(path);
      }
    }
  }

  return sortedPaths(watchPaths);
}

function toSnapshotPath(input: {
  readonly snapshotSourceRoot: string;
  readonly sourcePath: string;
  readonly sourceRoot: string;
}): string {
  if (!isPathInsideOrEqual(input.sourcePath, input.sourceRoot)) {
    throw new DevelopmentRuntimeSourceSnapshotError(
      `Cannot map source path "${input.sourcePath}" into a development runtime snapshot because it is outside source root "${input.sourceRoot}".`,
    );
  }

  return join(input.snapshotSourceRoot, relative(input.sourceRoot, input.sourcePath));
}

function sortedPaths(paths: Iterable<string>): string[] {
  return [...paths].sort((left, right) => left.localeCompare(right));
}

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
