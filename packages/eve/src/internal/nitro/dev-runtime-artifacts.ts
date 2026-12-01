import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, type Dirent } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import type { CompileAgentResult } from "#compiler/compile-agent.js";
import { resolveDevelopmentStateDirectory } from "#internal/application/dev-environment.js";
import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { readMaterializedAuthoredModuleIndex } from "#internal/materialized-authored-modules.js";
import {
  stageDevelopmentSourceSnapshot,
  toDevelopmentSourceSnapshotPath,
} from "#internal/nitro/dev-runtime-source-snapshot.js";
import { resolveExtensionExternalDependencyPaths } from "#internal/nitro/host/extension-external-dependencies.js";
import {
  resolveDevelopmentRuntimeArtifactsSnapshotsDirectory,
  writeDevelopmentGenerationMetadata,
} from "#internal/nitro/dev-runtime-generation-metadata.js";
import { atomicWriteFile } from "#shared/atomic-write-file.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { isErrnoCode } from "#shared/guards.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import { readOptionalFile } from "#shared/read-optional-file.js";

const DEV_RUNTIME_ARTIFACTS_DIRECTORY = "dev-runtime";
const DEV_RUNTIME_ARTIFACTS_POINTER_KIND = "eve-dev-runtime-artifacts-pointer";
const DEV_RUNTIME_ARTIFACTS_POINTER_VERSION = 2;
const DEV_RUNTIME_ARTIFACTS_ACTIVATED_MARKER = "activated";
const DEV_RUNTIME_ARTIFACTS_RETIRED_METADATA = "retired.json";
const DEV_RUNTIME_SNAPSHOT_GRACE_PERIOD_MS = 30 * 60 * 1_000;
const DEV_RUNTIME_SNAPSHOT_RETAIN_COUNT = 5;
const MANIFEST_ROOT_KEYS: ReadonlySet<string> = new Set(["appRoot", "agentRoot", "sourceRoot"]);

interface DevelopmentRuntimeArtifactsPointer {
  readonly appRoot: string;
  readonly kind: typeof DEV_RUNTIME_ARTIFACTS_POINTER_KIND;
  readonly runtimeAppRoot: string;
  readonly snapshotRoot: string;
  readonly version: typeof DEV_RUNTIME_ARTIFACTS_POINTER_VERSION;
}

interface ExtensionPackageRoot {
  readonly packageName: string;
  readonly sourceRoot: string;
}

interface SnapshotPruneEntry {
  readonly activated: boolean;
  readonly active: boolean;
  readonly mtimeMs: number;
  readonly path: string;
  readonly retiredAt: number | undefined;
}

interface ManifestRootRewrite {
  readonly appRoot: string;
  readonly extensionPackageRoots: readonly ExtensionPackageRoot[];
  readonly runtimeAppRoot: string;
  readonly snapshotSourceRoot: string;
  readonly sourceRoot: string;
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

export async function stageDevelopmentRuntimeArtifactsSnapshot(
  compileResult: CompileAgentResult,
): Promise<DevelopmentRuntimeArtifactsSnapshot> {
  const appRoot = compileResult.project.appRoot;
  const snapshotRoot = join(
    resolveDevelopmentRuntimeArtifactsSnapshotsDirectory(appRoot),
    `${Date.now().toString(36)}-${randomUUID()}`,
  );

  try {
    const sourceSnapshot = await stageDevelopmentSourceSnapshot({
      appRoot,
      authoredSourceRoots: collectExtensionMountSourceRoots(compileResult.manifest),
      snapshotRoot,
    });
    const runtimeAppRoot = sourceSnapshot.runtimeAppRoot;

    await mountPackage(resolvePackageRoot(), join(runtimeAppRoot, "node_modules", "eve"));
    await mountExtensionExternalDependencies({ manifest: compileResult.manifest, runtimeAppRoot });
    await cp(compileResult.paths.compileDirectoryPath, join(runtimeAppRoot, ".eve", "compile"), {
      recursive: true,
    });
    await rewriteSnapshotCompiledManifest({
      appRoot,
      extensionPackageRoots: (compileResult.manifest?.subagents ?? []).flatMap((subagent) =>
        subagent.owner.kind === "extension"
          ? [{ packageName: subagent.owner.packageName, sourceRoot: subagent.agent.appRoot }]
          : [],
      ),
      manifestPath: join(runtimeAppRoot, ".eve", "compile", "compiled-agent-manifest.json"),
      runtimeAppRoot,
      snapshotSourceRoot: sourceSnapshot.snapshotSourceRoot,
      sourceRoot: sourceSnapshot.sourceRoot,
    });
    await writeDevelopmentGenerationMetadata(snapshotRoot, { runtimeAppRoot });

    return {
      sourceWatchPaths: sourceSnapshot.watchPaths,
      runtimeAppRoot,
      snapshotRoot,
      snapshotSourceRoot: sourceSnapshot.snapshotSourceRoot,
      sourceRoot: sourceSnapshot.sourceRoot,
    };
  } catch (error) {
    await rm(snapshotRoot, { force: true, recursive: true }).catch(() => {});
    throw error;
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

  const markerPath = join(input.snapshot.snapshotRoot, DEV_RUNTIME_ARTIFACTS_ACTIVATED_MARKER);
  const pointerPath = resolveDevelopmentRuntimeArtifactsPointerPath(input.appRoot);
  const previousPointerSource = await readOptionalFile(pointerPath);
  const previousPointer = parseDevelopmentRuntimeArtifactsPointer(previousPointerSource);

  try {
    await writeFile(markerPath, "");
    await writeDevelopmentRuntimeArtifactsPointer(pointerPath, input);
  } catch (error) {
    throw await rollbackFailedActivation({
      cause: error,
      markerPath,
      pointerPath,
      previousPointerSource,
    });
  }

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
  return pointer === undefined
    ? undefined
    : { runtimeAppRoot: pointer.runtimeAppRoot, snapshotRoot: pointer.snapshotRoot };
}

export function readDevelopmentRuntimeArtifactsRevision(
  appRoot: string,
): DevelopmentRuntimeArtifactsRevision {
  const snapshotRoot = readDevelopmentRuntimeArtifactsSnapshotRoot(
    resolveDevelopmentRuntimeArtifactsPointerPath(appRoot),
  );
  return { revision: snapshotRoot ?? appRoot };
}

export async function pruneDevelopmentRuntimeArtifactsSnapshots(input: {
  readonly appRoot: string;
  readonly gracePeriodMs?: number;
  readonly now?: number;
  readonly retainCount?: number;
}): Promise<boolean> {
  const now = input.now ?? Date.now();
  const gracePeriodMs = Math.max(0, input.gracePeriodMs ?? DEV_RUNTIME_SNAPSHOT_GRACE_PERIOD_MS);
  const retainCount = Math.max(
    0,
    Math.trunc(input.retainCount ?? DEV_RUNTIME_SNAPSHOT_RETAIN_COUNT),
  );
  const snapshotsDirectory = resolveDevelopmentRuntimeArtifactsSnapshotsDirectory(input.appRoot);
  let entries: Dirent<string>[];

  try {
    entries = await readdir(snapshotsDirectory, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }

  const pointer = readDevelopmentRuntimeArtifactsPointer(
    resolveDevelopmentRuntimeArtifactsPointerPath(input.appRoot),
  );
  const activeSnapshotRoot = pointer === undefined ? undefined : resolve(pointer.snapshotRoot);
  const snapshots = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(
        async (entry) =>
          await readSnapshotPruneEntry({
            activeSnapshotRoot,
            now,
            path: join(snapshotsDirectory, entry.name),
          }),
      ),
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

async function readSnapshotPruneEntry(input: {
  readonly activeSnapshotRoot: string | undefined;
  readonly now: number;
  readonly path: string;
}): Promise<SnapshotPruneEntry> {
  const active = input.activeSnapshotRoot === resolve(input.path);
  const activated = existsSync(join(input.path, DEV_RUNTIME_ARTIFACTS_ACTIVATED_MARKER));
  let retiredAt: number | undefined;

  if (activated && !active) {
    try {
      retiredAt = await readRetiredAt(input.path);
      if (retiredAt === undefined) {
        await recordRetiredDevelopmentRuntimeArtifactsSnapshot(input.path, input.now);
        retiredAt = input.now;
      }
    } catch (error) {
      console.warn(
        `[eve:dev] failed to read or initialize runtime generation retirement metadata for "${input.path}": ${String(error)}`,
      );
    }
  }

  return {
    activated,
    active,
    mtimeMs: (await stat(input.path)).mtimeMs,
    path: input.path,
    retiredAt,
  };
}

async function recordRetiredDevelopmentRuntimeArtifactsSnapshot(
  snapshotRoot: string,
  retiredAt = Date.now(),
): Promise<void> {
  await writeFile(
    join(snapshotRoot, DEV_RUNTIME_ARTIFACTS_RETIRED_METADATA),
    `${JSON.stringify({ retiredAt })}\n`,
  );
}

async function readRetiredAt(snapshotRoot: string): Promise<number | undefined> {
  const source = await readOptionalFile(join(snapshotRoot, DEV_RUNTIME_ARTIFACTS_RETIRED_METADATA));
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

function collectExtensionMountSourceRoots(manifest?: CompiledAgentManifest): string[] {
  if (manifest === undefined) {
    return [];
  }

  return listManifestNodes(manifest).flatMap((node) =>
    (node.extensionMounts ?? []).map((mount) => mount.sourceRoot),
  );
}

type ManifestNode = Pick<CompiledAgentManifest, "extensionMounts">;

function listManifestNodes(manifest: CompiledAgentManifest): readonly ManifestNode[] {
  return [manifest, ...(manifest.subagents ?? []).map((subagent) => subagent.agent)];
}

async function mountExtensionExternalDependencies(input: {
  readonly manifest?: CompiledAgentManifest;
  readonly runtimeAppRoot: string;
}): Promise<void> {
  if (input.manifest === undefined) {
    return;
  }

  const mounts = listManifestNodes(input.manifest)
    .flatMap((node) => node.extensionMounts ?? [])
    .filter((mount) => (mount.externalDependencies ?? []).length > 0);

  for (const [dependency, entryPath] of Object.entries(
    resolveExtensionExternalDependencyPaths(mounts),
  )) {
    await mountPackage(
      findPackageRoot(entryPath, dependency),
      join(input.runtimeAppRoot, "node_modules", ...dependency.split("/")),
    );
  }
}

async function mountPackage(packageRoot: string, mountPath: string): Promise<void> {
  await mkdir(dirname(mountPath), { recursive: true });
  await rm(mountPath, { force: true, recursive: true });
  await symlink(packageRoot, mountPath, "junction");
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

async function rewriteSnapshotCompiledManifest(
  input: ManifestRootRewrite & { readonly manifestPath: string },
): Promise<void> {
  const manifest = JSON.parse(await readFile(input.manifestPath, "utf8")) as unknown;
  const rewritten = mapManifestRootPaths(manifest, (path, key) =>
    rewriteManifestRootPath(input, path, key),
  );

  await writeFile(input.manifestPath, `${JSON.stringify(rewritten, null, 2)}\n`);
}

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

function rewriteManifestRootPath(input: ManifestRootRewrite, path: string, key: string): string {
  const mapped = mapManifestRootPath(input, path, key);

  if (
    (key === "appRoot" || key === "agentRoot") &&
    !isPathInsideOrEqual(mapped, input.snapshotSourceRoot)
  ) {
    throw new Error(
      `Development runtime snapshot manifest root "${mapped}" is outside runtime snapshot source root "${input.snapshotSourceRoot}".`,
    );
  }

  return mapped;
}

function mapManifestRootPath(input: ManifestRootRewrite, path: string, key: string): string {
  if (key === "sourceRoot") {
    return mapSourcePath(input, path);
  }

  if (isPathInsideOrEqual(path, input.appRoot)) {
    const relativePath = relative(input.appRoot, path);
    return relativePath.length === 0
      ? input.runtimeAppRoot
      : join(input.runtimeAppRoot, relativePath);
  }

  const extension = input.extensionPackageRoots.find((root) =>
    isPathInsideOrEqual(path, root.sourceRoot),
  );

  return extension === undefined
    ? mapSourcePath(input, path)
    : join(
        input.runtimeAppRoot,
        "node_modules",
        extension.packageName,
        relative(extension.sourceRoot, path),
      );
}

function mapSourcePath(input: ManifestRootRewrite, path: string): string {
  return isPathInsideOrEqual(path, input.sourceRoot)
    ? toDevelopmentSourceSnapshotPath({
        snapshotSourceRoot: input.snapshotSourceRoot,
        sourcePath: path,
        sourceRoot: input.sourceRoot,
      })
    : path;
}

function createDevelopmentRuntimeArtifactsPointerSource(input: {
  readonly appRoot: string;
  readonly snapshot: DevelopmentRuntimeArtifactsSnapshot;
}): string {
  const pointer: DevelopmentRuntimeArtifactsPointer = {
    appRoot: input.appRoot,
    kind: DEV_RUNTIME_ARTIFACTS_POINTER_KIND,
    runtimeAppRoot: input.snapshot.runtimeAppRoot,
    snapshotRoot: input.snapshot.snapshotRoot,
    version: DEV_RUNTIME_ARTIFACTS_POINTER_VERSION,
  };

  return `${JSON.stringify(pointer, null, 2)}\n`;
}

async function writeDevelopmentRuntimeArtifactsPointer(
  pointerPath: string,
  input: { readonly appRoot: string; readonly snapshot: DevelopmentRuntimeArtifactsSnapshot },
): Promise<void> {
  await writeAtomicFile(pointerPath, createDevelopmentRuntimeArtifactsPointerSource(input));
}

async function writeAtomicFile(path: string, source: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await atomicWriteFile(path, source);
}

async function rollbackFailedActivation(input: {
  readonly cause: unknown;
  readonly markerPath: string;
  readonly pointerPath: string;
  readonly previousPointerSource: string | undefined;
}): Promise<unknown> {
  const restoration = await Promise.allSettled([
    input.previousPointerSource === undefined
      ? rm(input.pointerPath, { force: true })
      : writeAtomicFile(input.pointerPath, input.previousPointerSource),
    rm(input.markerPath, { force: true }),
  ]);
  const errors = restoration.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );

  if (errors.length === 0) {
    return input.cause;
  }

  return new AggregateError(
    [input.cause, ...errors],
    "Development runtime activation and rollback failed.",
    { cause: input.cause },
  );
}

function readDevelopmentRuntimeArtifactsPointer(
  pointerPath: string | undefined,
): DevelopmentRuntimeArtifactsPointer | undefined {
  if (pointerPath === undefined || !existsSync(pointerPath)) {
    return undefined;
  }

  try {
    return parseDevelopmentRuntimeArtifactsPointer(readFileSync(pointerPath, "utf8"));
  } catch {
    return undefined;
  }
}

function parseDevelopmentRuntimeArtifactsPointer(
  source: string | undefined,
): DevelopmentRuntimeArtifactsPointer | undefined {
  if (source === undefined) {
    return undefined;
  }

  let pointer: Partial<DevelopmentRuntimeArtifactsPointer>;

  try {
    pointer = JSON.parse(source) as Partial<DevelopmentRuntimeArtifactsPointer>;
  } catch {
    return undefined;
  }

  if (
    pointer.kind !== DEV_RUNTIME_ARTIFACTS_POINTER_KIND ||
    pointer.version !== DEV_RUNTIME_ARTIFACTS_POINTER_VERSION ||
    typeof pointer.appRoot !== "string" ||
    typeof pointer.runtimeAppRoot !== "string" ||
    pointer.runtimeAppRoot.length === 0 ||
    typeof pointer.snapshotRoot !== "string" ||
    pointer.snapshotRoot.length === 0
  ) {
    return undefined;
  }

  return {
    appRoot: pointer.appRoot,
    kind: DEV_RUNTIME_ARTIFACTS_POINTER_KIND,
    runtimeAppRoot: pointer.runtimeAppRoot,
    snapshotRoot: pointer.snapshotRoot,
    version: DEV_RUNTIME_ARTIFACTS_POINTER_VERSION,
  };
}

function isDevelopmentRuntimeArtifactsSnapshotRoot(appRoot: string, snapshotRoot: string): boolean {
  return (
    dirname(resolve(snapshotRoot)) ===
    resolve(resolveDevelopmentRuntimeArtifactsSnapshotsDirectory(appRoot))
  );
}
