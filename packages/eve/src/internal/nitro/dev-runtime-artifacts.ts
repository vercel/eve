import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, type Dirent } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import type { CompileAgentResult } from "#compiler/compile-agent.js";
import { resolveDevelopmentStateDirectory } from "#internal/application/dev-environment.js";
import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { readMaterializedAuthoredModuleIndex } from "#internal/materialized-authored-modules.js";
import { copyDevelopmentSourceSnapshot } from "#internal/nitro/dev-runtime-source-snapshot-copy.js";
import { resolveExtensionExternalDependencyPaths } from "#internal/nitro/host/extension-external-dependencies.js";
import {
  createDevelopmentSourceSnapshotPlan,
  toDevelopmentSourceSnapshotPath,
} from "#internal/nitro/dev-runtime-source-snapshot.js";
import { renameWithTransientBusyRetry } from "#shared/rename-with-retry.js";
import { isErrnoCode } from "#shared/guards.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { resolveDevelopmentRuntimeArtifactsSnapshotsDirectory } from "#internal/nitro/dev-runtime-generation-metadata.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";

const DEV_RUNTIME_ARTIFACTS_DIRECTORY = "dev-runtime";
const DEV_RUNTIME_ARTIFACTS_GENERATION_METADATA = "generation.json";
const DEV_RUNTIME_ARTIFACTS_POINTER_VERSION = 2;

export const DEVELOPMENT_RUNTIME_ARTIFACTS_ACTIVATED_MARKER = "activated";

const DEVELOPMENT_RUNTIME_ARTIFACTS_RETIRED_METADATA = "retired.json";
const DEVELOPMENT_RUNTIME_SNAPSHOT_GRACE_PERIOD_MS = 30 * 60 * 1_000;
const DEVELOPMENT_RUNTIME_SNAPSHOT_RETAIN_COUNT = 5;

interface DevelopmentRuntimeArtifactsPointer {
  readonly appRoot: string;
  readonly kind: "eve-dev-runtime-artifacts-pointer";
  readonly runtimeAppRoot: string;
  readonly snapshotRoot: string;
  readonly version: typeof DEV_RUNTIME_ARTIFACTS_POINTER_VERSION;
}

export interface DevelopmentRuntimeArtifactsRevision {
  readonly revision: string;
}

export interface DevelopmentRuntimeArtifactsSnapshot {
  readonly sourceWatchPaths?: readonly string[];
  readonly runtimeAppRoot: string;
  readonly snapshotRoot: string;
  readonly snapshotSourceRoot: string;
  readonly sourceRoot: string;
}

export interface ActiveDevelopmentRuntimeArtifactsSnapshot {
  readonly runtimeAppRoot: string;
  readonly snapshotRoot: string;
}

export function resolveDevelopmentRuntimeArtifactsPointerPath(appRoot: string): string {
  return join(
    resolveDevelopmentStateDirectory(appRoot),
    DEV_RUNTIME_ARTIFACTS_DIRECTORY,
    "current.json",
  );
}

function isDevelopmentRuntimeArtifactsSnapshotRoot(appRoot: string, snapshotRoot: string): boolean {
  return (
    dirname(resolve(snapshotRoot)) ===
    resolve(resolveDevelopmentRuntimeArtifactsSnapshotsDirectory(appRoot))
  );
}

export async function stageDevelopmentRuntimeArtifactsSnapshot(
  compileResult: CompileAgentResult,
): Promise<DevelopmentRuntimeArtifactsSnapshot> {
  const snapshotRoot = join(
    resolveDevelopmentRuntimeArtifactsSnapshotsDirectory(compileResult.project.appRoot),
    `${Date.now().toString(36)}-${randomUUID()}`,
  );
  const sourceSnapshotPlan = await createDevelopmentSourceSnapshotPlan({
    appRoot: compileResult.project.appRoot,
    authoredSourceRoots: collectExtensionMountSourceRoots(compileResult.manifest),
    snapshotRoot,
  });

  try {
    await copyDevelopmentSourceSnapshot(sourceSnapshotPlan);
    await mountFrameworkPackage(sourceSnapshotPlan.runtimeAppRoot);
    await mountExtensionExternalDependencies({
      manifest: compileResult.manifest,
      runtimeAppRoot: sourceSnapshotPlan.runtimeAppRoot,
    });
    await cp(
      compileResult.paths.compileDirectoryPath,
      join(sourceSnapshotPlan.runtimeAppRoot, ".eve", "compile"),
      {
        recursive: true,
      },
    );
    await rewriteSnapshotCompiledManifest({
      appRoot: compileResult.project.appRoot,
      extensionPackageRoots: (compileResult.manifest?.subagents ?? []).flatMap((subagent) =>
        subagent.owner.kind === "extension"
          ? [{ sourceRoot: subagent.agent.appRoot, packageName: subagent.owner.packageName }]
          : [],
      ),
      manifestPath: join(
        sourceSnapshotPlan.runtimeAppRoot,
        ".eve",
        "compile",
        "compiled-agent-manifest.json",
      ),
      runtimeAppRoot: sourceSnapshotPlan.runtimeAppRoot,
      snapshotSourceRoot: sourceSnapshotPlan.snapshotSourceRoot,
      sourceRoot: sourceSnapshotPlan.sourceRoot,
    });
    await validateSnapshotCompiledManifestRoots({
      manifestPath: join(
        sourceSnapshotPlan.runtimeAppRoot,
        ".eve",
        "compile",
        "compiled-agent-manifest.json",
      ),
      snapshotSourceRoot: sourceSnapshotPlan.snapshotSourceRoot,
    });
    await writeFile(
      join(snapshotRoot, DEV_RUNTIME_ARTIFACTS_GENERATION_METADATA),
      `${JSON.stringify({ runtimeAppRoot: sourceSnapshotPlan.runtimeAppRoot })}\n`,
    );
  } catch (error) {
    await rm(snapshotRoot, { force: true, recursive: true }).catch(() => {});
    throw error;
  }

  return {
    sourceWatchPaths: sourceSnapshotPlan.watchPaths,
    runtimeAppRoot: sourceSnapshotPlan.runtimeAppRoot,
    snapshotRoot,
    snapshotSourceRoot: sourceSnapshotPlan.snapshotSourceRoot,
    sourceRoot: sourceSnapshotPlan.sourceRoot,
  };
}

async function mountFrameworkPackage(runtimeAppRoot: string): Promise<void> {
  const mountPath = join(runtimeAppRoot, "node_modules", "eve");
  await mkdir(dirname(mountPath), { recursive: true });
  await rm(mountPath, { force: true, recursive: true });
  await symlink(resolvePackageRoot(), mountPath, "junction");
}

async function mountExtensionExternalDependencies(input: {
  readonly manifest?: CompiledAgentManifest;
  readonly runtimeAppRoot: string;
}): Promise<void> {
  if (input.manifest === undefined) {
    return;
  }

  const mounts = [
    input.manifest,
    ...(input.manifest.subagents ?? []).map((subagent) => subagent.agent),
  ]
    .flatMap((node) => node.extensionMounts ?? [])
    .filter((mount) => (mount.externalDependencies ?? []).length > 0);

  for (const [dependency, entryPath] of Object.entries(
    resolveExtensionExternalDependencyPaths(mounts),
  )) {
    const packageRoot = findPackageRoot(entryPath, dependency);
    const mountPath = join(input.runtimeAppRoot, "node_modules", ...dependency.split("/"));
    await mkdir(dirname(mountPath), { recursive: true });
    await rm(mountPath, { force: true, recursive: true });
    await symlink(packageRoot, mountPath, "junction");
  }
}

function findPackageRoot(entryPath: string, packageName: string): string {
  let directory = dirname(entryPath);

  while (true) {
    const packageJsonPath = join(directory, "package.json");
    if (existsSync(packageJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: unknown };
        if (pkg.name === packageName) {
          return directory;
        }
      } catch {}
    }

    const parent = dirname(directory);
    if (parent === directory) {
      throw new Error(
        `Cannot locate package root for extension external dependency "${packageName}".`,
      );
    }
    directory = parent;
  }
}

export async function activateDevelopmentRuntimeArtifactsSnapshot(input: {
  readonly appRoot: string;
  readonly snapshot: DevelopmentRuntimeArtifactsSnapshot;
}): Promise<void> {
  const materializedIndex = await readMaterializedAuthoredModuleIndex(
    input.snapshot.runtimeAppRoot,
  );
  if (
    materializedIndex === undefined ||
    !existsSync(join(input.snapshot.runtimeAppRoot, ".eve", "compile", materializedIndex.moduleMap))
  ) {
    throw new Error(
      `Cannot activate development runtime generation "${input.snapshot.snapshotRoot}" before its authored modules are materialized.`,
    );
  }

  const markerPath = join(
    input.snapshot.snapshotRoot,
    DEVELOPMENT_RUNTIME_ARTIFACTS_ACTIVATED_MARKER,
  );
  const pointerPath = resolveDevelopmentRuntimeArtifactsPointerPath(input.appRoot);
  const previousPointer = readDevelopmentRuntimeArtifactsPointer(pointerPath);
  const previousPointerSource = await readOptionalFile(pointerPath);

  try {
    await writeFile(markerPath, "");
    await writeDevelopmentRuntimeArtifactsPointer(input);
    if (
      previousPointer !== undefined &&
      previousPointer.snapshotRoot !== input.snapshot.snapshotRoot &&
      isDevelopmentRuntimeArtifactsSnapshotRoot(input.appRoot, previousPointer.snapshotRoot)
    ) {
      await recordRetiredDevelopmentRuntimeArtifactsSnapshot(previousPointer.snapshotRoot).catch(
        (error) => {
          console.warn(
            `[eve:dev] failed to record retired runtime generation "${previousPointer.snapshotRoot}": ${String(error)}`,
          );
        },
      );
    }
  } catch (error) {
    throw await rollbackFailedActivation({
      cause: error,
      markerPath,
      pointerPath,
      previousPointerSource,
    });
  }
}

export function readDevelopmentRuntimeArtifactsSnapshotRoot(
  pointerPath: string | undefined,
): string | undefined {
  return readDevelopmentRuntimeArtifactsPointer(pointerPath)?.runtimeAppRoot;
}

export function readActiveDevelopmentRuntimeArtifactsSnapshot(
  appRoot: string,
): ActiveDevelopmentRuntimeArtifactsSnapshot | undefined {
  const pointer = readDevelopmentRuntimeArtifactsPointer(
    resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
  );
  if (pointer === undefined) {
    return undefined;
  }
  return {
    runtimeAppRoot: pointer.runtimeAppRoot,
    snapshotRoot: pointer.snapshotRoot,
  };
}

export function readDevelopmentRuntimeArtifactsRevision(
  appRoot: string,
): DevelopmentRuntimeArtifactsRevision {
  const snapshotRoot = readDevelopmentRuntimeArtifactsSnapshotRoot(
    resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
  );
  return {
    revision: snapshotRoot ?? appRoot,
  };
}

export async function pruneDevelopmentRuntimeArtifactsSnapshots(input: {
  readonly appRoot: string;
  readonly gracePeriodMs?: number;
  readonly now?: number;
  readonly retainCount?: number;
}): Promise<boolean> {
  const pointer = readDevelopmentRuntimeArtifactsPointer(
    resolveDevelopmentRuntimeArtifactsPointerPath(input.appRoot),
  );
  return await pruneDevelopmentRuntimeArtifactsSnapshotDirectory({
    activeSnapshotRoot: pointer?.snapshotRoot,
    gracePeriodMs: input.gracePeriodMs,
    now: input.now,
    retainCount: input.retainCount,
    snapshotsDirectory: resolveDevelopmentRuntimeArtifactsSnapshotsDirectory(input.appRoot),
  });
}
function collectExtensionMountSourceRoots(manifest?: CompiledAgentManifest): string[] {
  if (manifest === undefined) {
    return [];
  }

  return [manifest, ...(manifest.subagents ?? []).map((subagent) => subagent.agent)].flatMap(
    (node) => (node.extensionMounts ?? []).map((mount) => mount.sourceRoot),
  );
}

function readDevelopmentRuntimeArtifactsPointer(
  pointerPath: string | undefined,
): DevelopmentRuntimeArtifactsPointer | undefined {
  if (pointerPath === undefined || !existsSync(pointerPath)) {
    return undefined;
  }

  try {
    const pointer = JSON.parse(
      readFileSync(pointerPath, "utf8"),
    ) as Partial<DevelopmentRuntimeArtifactsPointer>;

    if (
      pointer.kind === "eve-dev-runtime-artifacts-pointer" &&
      pointer.version === DEV_RUNTIME_ARTIFACTS_POINTER_VERSION &&
      typeof pointer.appRoot === "string" &&
      typeof pointer.runtimeAppRoot === "string" &&
      pointer.runtimeAppRoot.length > 0 &&
      typeof pointer.snapshotRoot === "string" &&
      pointer.snapshotRoot.length > 0
    ) {
      return {
        appRoot: pointer.appRoot,
        kind: "eve-dev-runtime-artifacts-pointer",
        runtimeAppRoot: pointer.runtimeAppRoot,
        snapshotRoot: pointer.snapshotRoot,
        version: DEV_RUNTIME_ARTIFACTS_POINTER_VERSION,
      };
    }

    return undefined;
  } catch {
    return undefined;
  }
}

interface ExtensionPackageRoot {
  readonly sourceRoot: string;
  readonly packageName: string;
}

async function rewriteSnapshotCompiledManifest(input: {
  readonly appRoot: string;
  readonly extensionPackageRoots: readonly ExtensionPackageRoot[];
  readonly manifestPath: string;
  readonly runtimeAppRoot: string;
  readonly snapshotSourceRoot: string;
  readonly sourceRoot: string;
}): Promise<void> {
  const manifest = JSON.parse(await readFile(input.manifestPath, "utf8")) as unknown;
  const rewritten = rewriteManifestRoots({
    appRoot: input.appRoot,
    extensionPackageRoots: input.extensionPackageRoots,
    runtimeAppRoot: input.runtimeAppRoot,
    snapshotSourceRoot: input.snapshotSourceRoot,
    sourceRoot: input.sourceRoot,
    value: manifest,
  });

  await writeFile(input.manifestPath, `${JSON.stringify(rewritten, null, 2)}\n`);
}

function rewriteManifestRoots(input: {
  readonly appRoot: string;
  readonly extensionPackageRoots: readonly ExtensionPackageRoot[];
  readonly runtimeAppRoot: string;
  readonly snapshotSourceRoot: string;
  readonly sourceRoot: string;
  readonly value: unknown;
}): unknown {
  return mapManifestRootPaths(input.value, (path, key) => {
    if (key === "sourceRoot") {
      return rewritePathWithinSourceRoot({
        path,
        snapshotSourceRoot: input.snapshotSourceRoot,
        sourceRoot: input.sourceRoot,
      });
    }
    if (
      isPathInsideOrEqual(path, input.appRoot) ||
      input.extensionPackageRoots.some((root) => isPathInsideOrEqual(path, root.sourceRoot))
    ) {
      return rewritePathWithinAppRoot({
        appRoot: input.appRoot,
        extensionPackageRoots: input.extensionPackageRoots,
        path,
        runtimeAppRoot: input.runtimeAppRoot,
      });
    }
    return rewritePathWithinSourceRoot({
      path,
      snapshotSourceRoot: input.snapshotSourceRoot,
      sourceRoot: input.sourceRoot,
    });
  });
}

const MANIFEST_ROOT_KEYS: ReadonlySet<string> = new Set(["appRoot", "agentRoot", "sourceRoot"]);

function mapManifestRootPaths(
  value: unknown,
  rewrite: (path: string, key: string) => string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => mapManifestRootPaths(entry, rewrite));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const mapped: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    mapped[key] =
      typeof entry === "string" && MANIFEST_ROOT_KEYS.has(key)
        ? rewrite(entry, key)
        : mapManifestRootPaths(entry, rewrite);
  }
  return mapped;
}

function rewritePathWithinSourceRoot(input: {
  readonly path: string;
  readonly snapshotSourceRoot: string;
  readonly sourceRoot: string;
}): string {
  if (!isPathInsideOrEqual(input.path, input.sourceRoot)) {
    return input.path;
  }

  return toDevelopmentSourceSnapshotPath({
    snapshotSourceRoot: input.snapshotSourceRoot,
    sourcePath: input.path,
    sourceRoot: input.sourceRoot,
  });
}

function rewritePathWithinAppRoot(input: {
  readonly appRoot: string;
  readonly extensionPackageRoots: readonly ExtensionPackageRoot[];
  readonly path: string;
  readonly runtimeAppRoot: string;
}): string {
  if (!isPathInsideOrEqual(input.path, input.appRoot)) {
    const extension = input.extensionPackageRoots.find((root) =>
      isPathInsideOrEqual(input.path, root.sourceRoot),
    );
    return extension === undefined
      ? input.path
      : join(
          input.runtimeAppRoot,
          "node_modules",
          extension.packageName,
          relative(extension.sourceRoot, input.path),
        );
  }

  const relativePath = relative(input.appRoot, input.path);
  if (relativePath.length === 0) {
    return input.runtimeAppRoot;
  }

  return join(input.runtimeAppRoot, relativePath);
}

async function writeDevelopmentRuntimeArtifactsPointer(input: {
  readonly appRoot: string;
  readonly snapshot: DevelopmentRuntimeArtifactsSnapshot;
}): Promise<void> {
  const pointerPath = resolveDevelopmentRuntimeArtifactsPointerPath(input.appRoot);
  const pointer: DevelopmentRuntimeArtifactsPointer = {
    appRoot: input.appRoot,
    kind: "eve-dev-runtime-artifacts-pointer",
    runtimeAppRoot: input.snapshot.runtimeAppRoot,
    snapshotRoot: input.snapshot.snapshotRoot,
    version: DEV_RUNTIME_ARTIFACTS_POINTER_VERSION,
  };

  await writeDevelopmentRuntimeArtifactsPointerSource(
    pointerPath,
    `${JSON.stringify(pointer, null, 2)}\n`,
  );
}

async function writeDevelopmentRuntimeArtifactsPointerSource(
  pointerPath: string,
  source: string,
): Promise<void> {
  const temporaryPointerPath = `${pointerPath}.${randomUUID()}.tmp`;
  await mkdir(dirname(pointerPath), { recursive: true });
  await writeFile(temporaryPointerPath, source);
  try {
    await renameWithTransientBusyRetry(temporaryPointerPath, pointerPath);
  } catch (error) {
    await rm(temporaryPointerPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function rollbackFailedActivation(input: {
  readonly cause: unknown;
  readonly markerPath: string;
  readonly pointerPath: string;
  readonly previousPointerSource: string | undefined;
}): Promise<unknown> {
  const rollbackError = await restoreDevelopmentRuntimeArtifactsActivation(input);
  if (rollbackError === undefined) {
    return input.cause;
  }
  return new AggregateError(
    [input.cause, rollbackError],
    "Development runtime activation and rollback failed.",
    { cause: input.cause },
  );
}

async function restoreDevelopmentRuntimeArtifactsActivation(input: {
  readonly markerPath: string;
  readonly pointerPath: string;
  readonly previousPointerSource: string | undefined;
}): Promise<AggregateError | undefined> {
  const restoration = await Promise.allSettled([
    input.previousPointerSource === undefined
      ? rm(input.pointerPath, { force: true })
      : writeDevelopmentRuntimeArtifactsPointerSource(
          input.pointerPath,
          input.previousPointerSource,
        ),
    rm(input.markerPath, { force: true }),
  ]);
  const errors = restoration.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (errors.length === 0) {
    return undefined;
  }
  return new AggregateError(errors, "Failed to restore development runtime activation.");
}

async function validateSnapshotCompiledManifestRoots(input: {
  readonly manifestPath: string;
  readonly snapshotSourceRoot: string;
}): Promise<void> {
  const manifest = JSON.parse(await readFile(input.manifestPath, "utf8")) as unknown;
  const rootPaths = collectManifestRootPaths(manifest);

  for (const path of rootPaths) {
    if (isPathInsideOrEqual(path, input.snapshotSourceRoot)) {
      continue;
    }

    throw new Error(
      `Development runtime snapshot manifest root "${path}" is outside runtime snapshot source root "${input.snapshotSourceRoot}".`,
    );
  }
}

function collectManifestRootPaths(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectManifestRootPaths(entry));
  }

  if (value === null || typeof value !== "object") {
    return [];
  }

  const paths: string[] = [];

  for (const [key, entryValue] of Object.entries(value)) {
    if ((key === "appRoot" || key === "agentRoot") && typeof entryValue === "string") {
      paths.push(entryValue);
      continue;
    }

    paths.push(...collectManifestRootPaths(entryValue));
  }

  return paths;
}

export async function recordRetiredDevelopmentRuntimeArtifactsSnapshot(
  snapshotRoot: string,
  retiredAt = Date.now(),
): Promise<void> {
  await writeFile(
    join(snapshotRoot, DEVELOPMENT_RUNTIME_ARTIFACTS_RETIRED_METADATA),
    `${JSON.stringify({ retiredAt })}\n`,
  );
}

async function pruneDevelopmentRuntimeArtifactsSnapshotDirectory(input: {
  readonly activeSnapshotRoot: string | undefined;
  readonly gracePeriodMs?: number;
  readonly now?: number;
  readonly retainCount?: number;
  readonly snapshotsDirectory: string;
}): Promise<boolean> {
  const now = input.now ?? Date.now();
  const gracePeriodMs = Math.max(
    0,
    input.gracePeriodMs ?? DEVELOPMENT_RUNTIME_SNAPSHOT_GRACE_PERIOD_MS,
  );
  const retainCount = Math.max(
    0,
    Math.trunc(input.retainCount ?? DEVELOPMENT_RUNTIME_SNAPSHOT_RETAIN_COUNT),
  );
  let entries: Dirent<string>[];
  try {
    entries = await readdir(input.snapshotsDirectory, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }

  const activeSnapshotRoot =
    input.activeSnapshotRoot === undefined ? undefined : resolve(input.activeSnapshotRoot);
  const snapshots = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const path = join(input.snapshotsDirectory, entry.name);
        const active = activeSnapshotRoot === resolve(path);
        const activated = existsSync(join(path, DEVELOPMENT_RUNTIME_ARTIFACTS_ACTIVATED_MARKER));
        let retiredAt: number | undefined;
        if (activated && !active) {
          try {
            retiredAt = await readRetiredAt(path);
            if (retiredAt === undefined) {
              await recordRetiredDevelopmentRuntimeArtifactsSnapshot(path, now);
              retiredAt = now;
            }
          } catch (error) {
            console.warn(
              `[eve:dev] failed to read or initialize runtime generation retirement metadata for "${path}": ${String(error)}`,
            );
          }
        }
        return {
          activated,
          active,
          path,
          retiredAt,
          mtimeMs: (await stat(path)).mtimeMs,
        };
      }),
  );
  const retainedRetiredPaths = new Set(
    snapshots
      .flatMap((snapshot) =>
        snapshot.retiredAt === undefined
          ? []
          : [{ path: snapshot.path, retiredAt: snapshot.retiredAt }],
      )
      .sort((left, right) => right.retiredAt - left.retiredAt)
      .slice(0, retainCount)
      .map((snapshot) => snapshot.path),
  );
  const retainedStagedPaths = new Set(
    snapshots
      .filter((snapshot) => !snapshot.activated)
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
      .slice(0, retainCount)
      .map((snapshot) => snapshot.path),
  );

  const removed = await Promise.all(
    snapshots.map(async (snapshot) => {
      if (
        snapshot.active ||
        (snapshot.activated && snapshot.retiredAt === undefined) ||
        retainedRetiredPaths.has(snapshot.path) ||
        retainedStagedPaths.has(snapshot.path) ||
        (snapshot.retiredAt !== undefined && now - snapshot.retiredAt <= gracePeriodMs) ||
        (!snapshot.activated && now - snapshot.mtimeMs <= gracePeriodMs)
      ) {
        return false;
      }
      await rm(snapshot.path, { force: true, recursive: true });
      return true;
    }),
  );
  return removed.some(Boolean);
}

async function readRetiredAt(snapshotRoot: string): Promise<number | undefined> {
  const source = await readOptionalFile(
    join(snapshotRoot, DEVELOPMENT_RUNTIME_ARTIFACTS_RETIRED_METADATA),
  );
  if (source === undefined) {
    return undefined;
  }
  let metadata: unknown;
  try {
    metadata = JSON.parse(source);
  } catch {
    return undefined;
  }
  if (
    typeof metadata === "object" &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    "retiredAt" in metadata &&
    typeof metadata.retiredAt === "number" &&
    Number.isFinite(metadata.retiredAt) &&
    metadata.retiredAt >= 0
  ) {
    return metadata.retiredAt;
  }
  return undefined;
}
