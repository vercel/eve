import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { ResolvedChannelDefinition } from "#compiler/types.js";
import {
  createRuntimeSession,
  getActiveRuntimeSession,
  setRuntimeSessionCompiledArtifacts,
  withRuntimeSession,
} from "#execution/session/runtime-session.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { modelMetadataSchema, type ModelMetadata } from "#compiler/model-catalog.js";
import { markMountedHostScheduleCollection } from "#schedules/tools/layers.js";
import { stampScheduleCollectionSource } from "#shared/schedule-collection-definition.js";
import { assertBundleFormatVersion, IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { resolveAppRootPaths } from "#shared/portable-app-root.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export type RuntimeCompiledArtifactsSource =
  | RuntimeBundledCompiledArtifactsSource
  | RuntimeDiskCompiledArtifactsSource
  | RuntimeMemoryCompiledArtifactsSource;

interface RuntimeCompiledArtifactsSourceIdentity {
  readonly agentId?: string;
}

export interface RuntimeMemoryCompiledArtifactsSource extends RuntimeCompiledArtifactsSourceIdentity {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly appRoot: string;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id: string;
  readonly kind: "memory";
  readonly metadata: CompileMetadata | null;
  readonly modelMetadata: ModelMetadata;
  readonly sandboxAppRoot?: string;
  sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
  readonly sandboxScope?: string;
}

export interface RuntimeBundledCompiledArtifactsSource extends RuntimeCompiledArtifactsSourceIdentity {
  readonly kind: "bundled";
  readonly sandboxScope?: string;
}

export interface RuntimeDiskCompiledArtifactsSource extends RuntimeCompiledArtifactsSourceIdentity {
  readonly appRoot: string;
  readonly kind: "disk";
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
  readonly materializationRef?: string;
  readonly scheduleCollectionsSource?: RuntimeCompiledArtifactsSource;
}

export interface RuntimeCompilerArtifactPaths {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly compileDirectoryPath: string;
  readonly compileMetadataPath: string;
  readonly diagnosticsPath: string;
  readonly discoveryDirectoryPath: string;
  readonly discoveryManifestPath: string;
  readonly modelMetadataPath: string;
  readonly sandboxPreparedArtifactsPath: string;
}

export interface StaticAgentEntry {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly agentName: string;
  readonly hostMetadata: HostBuildMetadata;
}

export interface BundledCompiledArtifacts {
  readonly agentConfig?: RuntimeAgentDefinition;
  readonly agentEntry?: StaticAgentEntry;
  readonly hostMetadata?: HostBuildMetadata;
  readonly loadAgentEntry?: () => Promise<StaticAgentEntry>;
  readonly loadRootChannels?: () => Promise<readonly ResolvedChannelDefinition[]>;
  readonly metadata?: CompileMetadata;
  readonly modelMetadata?: ModelMetadata;
  readonly sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
}

export interface WithBundledCompiledArtifactsInput extends BundledCompiledArtifacts {
  readonly sessionId?: string;
}

export class LoadAgentEntryError extends Error {
  readonly agentEntryPath?: string;

  constructor(message: string, agentEntryPath?: string) {
    super(message);
    this.name = "LoadAgentEntryError";
    if (agentEntryPath !== undefined) this.agentEntryPath = agentEntryPath;
  }
}

export class CompileMetadataVersionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompileMetadataVersionMismatchError";
  }
}

export function createBundledRuntimeCompiledArtifactsSource(
  sandboxScope?: string,
): RuntimeBundledCompiledArtifactsSource {
  return sandboxScope === undefined ? { kind: "bundled" } : { kind: "bundled", sandboxScope };
}

export function createDiskRuntimeCompiledArtifactsSource(
  appRoot: string,
  options: {
    readonly sandboxAppRoot?: string;
    readonly sandboxScope?: string;
  } = {},
): RuntimeDiskCompiledArtifactsSource {
  if (options.sandboxAppRoot !== undefined || options.sandboxScope !== undefined) {
    return {
      appRoot,
      kind: "disk",
      sandboxAppRoot: options.sandboxAppRoot,
      sandboxScope: options.sandboxScope,
    };
  }
  return { appRoot, kind: "disk" };
}

export function createMemoryRuntimeCompiledArtifactsSource(input: {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly appRoot: string;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id: string;
  readonly metadata: CompileMetadata | null;
  readonly modelMetadata: ModelMetadata;
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
}): RuntimeMemoryCompiledArtifactsSource {
  return { ...input, kind: "memory" };
}

export function getRuntimeCompiledArtifactsSandboxAppRoot(
  source: RuntimeCompiledArtifactsSource,
): string | undefined {
  return source.kind === "disk" || source.kind === "memory"
    ? (source.sandboxAppRoot ?? source.appRoot)
    : undefined;
}

export function getRuntimeCompiledArtifactsCacheKey(
  source: RuntimeCompiledArtifactsSource,
): string {
  const agent = source.agentId === undefined ? "" : `:agent=${encodeURIComponent(source.agentId)}`;
  if (source.kind === "memory") return `memory:${source.id}${agent}`;
  if (source.kind !== "disk") return `bundled${agent}`;
  const base = `disk:${source.appRoot}${agent}`;
  return source.scheduleCollectionsSource === undefined
    ? base
    : `${base}:schedules=${getRuntimeCompiledArtifactsCacheKey(source.scheduleCollectionsSource)}`;
}

export function resolveRuntimeCompilerArtifactPaths(
  appRoot: string,
  artifactsRoot?: string,
): RuntimeCompilerArtifactPaths {
  const resolvedAppRoot = resolve(appRoot);
  const eveRoot =
    artifactsRoot === undefined ? join(resolvedAppRoot, ".eve") : resolve(artifactsRoot);
  const discoveryDirectoryPath = join(eveRoot, "discovery");
  const compileDirectoryPath = join(eveRoot, "compile");
  return {
    agentEntryPath: join(compileDirectoryPath, "agent-entry.mjs"),
    appRoot: resolvedAppRoot,
    compileDirectoryPath,
    compileMetadataPath: join(compileDirectoryPath, "compile-metadata.json"),
    diagnosticsPath: join(discoveryDirectoryPath, "diagnostics.json"),
    discoveryDirectoryPath,
    discoveryManifestPath: join(discoveryDirectoryPath, "agent-discovery-manifest.json"),
    modelMetadataPath: join(compileDirectoryPath, "model-metadata.json"),
    sandboxPreparedArtifactsPath: join(compileDirectoryPath, "sandbox-prepared-artifacts.json"),
  };
}

export function installBundledCompiledArtifacts(input: BundledCompiledArtifacts): void {
  setRuntimeSessionCompiledArtifacts(getActiveRuntimeSession(), {
    agentConfig: input.agentConfig,
    agentEntry: input.agentEntry,
    hostMetadata: input.hostMetadata,
    loadAgentEntry: input.loadAgentEntry,
    loadRootChannels: input.loadRootChannels,
    metadata: input.metadata,
    modelMetadata: input.modelMetadata,
    sandboxPreparedArtifacts: input.sandboxPreparedArtifacts,
  });
}

export async function withBundledCompiledArtifacts<T>(
  input: WithBundledCompiledArtifactsInput,
  fn: () => Promise<T> | T,
): Promise<T> {
  const session = createRuntimeSession(input.sessionId ?? "bundled-compiled-artifacts");
  return await withRuntimeSession(session, async () => {
    installBundledCompiledArtifacts(input);
    return await fn();
  });
}

export function readBundledCompiledArtifacts(): BundledCompiledArtifacts | null {
  return getActiveRuntimeSession().compiledArtifacts;
}

export interface CompiledArtifactsOverride {
  readonly resolve: (
    request: Request,
  ) =>
    | Promise<RuntimeCompiledArtifactsSource | undefined>
    | RuntimeCompiledArtifactsSource
    | undefined;
  readonly materialize: (
    source: RuntimeDiskCompiledArtifactsSource & { readonly materializationRef: string },
  ) => Promise<RuntimeDiskCompiledArtifactsSource | void>;
}

const OVERRIDE_KEY = Symbol.for("eve.compiledArtifactsOverride");
type OverrideHolder = { [OVERRIDE_KEY]?: CompiledArtifactsOverride };

export function installCompiledArtifactsOverride(override: CompiledArtifactsOverride): void {
  (globalThis as OverrideHolder)[OVERRIDE_KEY] = override;
}

export function readCompiledArtifactsOverride(): CompiledArtifactsOverride | undefined {
  return (globalThis as OverrideHolder)[OVERRIDE_KEY];
}

export async function materializeCompiledArtifactsSource(
  source: RuntimeCompiledArtifactsSource,
): Promise<RuntimeCompiledArtifactsSource> {
  if (source.kind !== "disk" || source.materializationRef === undefined) return source;
  const { materializedSources } = getActiveRuntimeSession();
  const key = `${source.materializationRef}|${getRuntimeCompiledArtifactsCacheKey(source)}`;
  const existing = materializedSources.get(key);
  if (existing !== undefined) return existing;
  const pending = runMaterializer({ ...source, materializationRef: source.materializationRef });
  materializedSources.set(key, pending);
  pending.catch(() => {
    if (materializedSources.get(key) === pending) materializedSources.delete(key);
  });
  return pending;
}

async function runMaterializer(
  source: RuntimeDiskCompiledArtifactsSource & { readonly materializationRef: string },
): Promise<RuntimeCompiledArtifactsSource> {
  const override = readCompiledArtifactsOverride();
  if (override === undefined) {
    throw new Error(
      `Compiled artifacts "${source.materializationRef}" need a materializer, but none is installed.`,
    );
  }
  const returned = (await override.materialize(source)) ?? source;
  const sandboxScope = returned.sandboxScope ?? source.sandboxScope;
  const scheduleCollectionsSource =
    returned.scheduleCollectionsSource ?? source.scheduleCollectionsSource;
  const materialized: RuntimeDiskCompiledArtifactsSource = {
    ...returned,
    ...(sandboxScope !== undefined && { sandboxScope }),
    ...(scheduleCollectionsSource !== undefined && { scheduleCollectionsSource }),
    ...(source.agentId !== undefined && { agentId: source.agentId }),
  };
  if (materialized.scheduleCollectionsSource !== undefined) return materialized;
  if (readBundledCompiledArtifacts() === null) return materialized;
  return {
    ...materialized,
    scheduleCollectionsSource: createBundledRuntimeCompiledArtifactsSource(
      materialized.sandboxScope,
    ),
  };
}

export async function loadStaticAgentEntry(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly importAgentEntry?: (agentEntryPath: string) => Promise<Record<string, unknown>>;
}): Promise<StaticAgentEntry> {
  const source = input.compiledArtifactsSource;
  if (source.kind === "memory") {
    return {
      agentConfig: source.agentConfig,
      agentName: source.agentConfig.name ?? source.hostMetadata?.agentName ?? source.id,
      hostMetadata: source.hostMetadata!,
    };
  }
  if (source.kind === "disk") {
    const agentEntryPath = resolveRuntimeCompilerArtifactPaths(source.appRoot).agentEntryPath;
    try {
      const entryStat = input.importAgentEntry === undefined ? await stat(agentEntryPath) : null;
      const mod = (await (input.importAgentEntry?.(agentEntryPath) ??
        import(
          `${createFileImportSpecifier(agentEntryPath)}?m=${Math.floor(entryStat!.mtimeMs).toString(36)}`
        ))) as {
        agentConfig?: RuntimeAgentDefinition;
        agentEntryData?: unknown;
        bundleFormatVersion?: number;
        createAgentEntry?: (data: unknown) => unknown;
        hostMetadata?: HostBuildMetadata;
      };
      assertBundleFormatVersion(mod.bundleFormatVersion, agentEntryPath);
      if (mod.bundleFormatVersion === undefined) {
        throw new IncompatibleBundleFormatError({
          actualVersion: mod.bundleFormatVersion,
          bundlePath: agentEntryPath,
        });
      }
      if (typeof mod.createAgentEntry === "function") {
        return assertStaticAgentEntry(
          mod.createAgentEntry(resolveAppRootPaths(mod.agentEntryData, source.appRoot)),
          agentEntryPath,
        );
      }
      if (mod.agentConfig !== undefined && mod.hostMetadata !== undefined) {
        const hostMetadata = resolveAppRootPaths(mod.hostMetadata, source.appRoot);
        return assertStaticAgentEntry(
          {
            agentConfig: mod.agentConfig,
            agentName: mod.agentConfig.name ?? hostMetadata.agentName,
            hostMetadata,
          },
          agentEntryPath,
        );
      }
      throw new IncompatibleBundleFormatError({
        actualVersion: mod.bundleFormatVersion,
        bundlePath: agentEntryPath,
      });
    } catch (error) {
      if (error instanceof LoadAgentEntryError || error instanceof IncompatibleBundleFormatError)
        throw error;
      throw new LoadAgentEntryError(
        error instanceof Error ? error.message : "Unknown compiled artifact load failure.",
        agentEntryPath,
      );
    }
  }
  const bundled = readBundledCompiledArtifacts();
  if (bundled?.agentEntry !== undefined) {
    return assertStaticAgentEntry(bundled.agentEntry, "bundled agent entry");
  }
  if (bundled?.loadAgentEntry !== undefined) {
    return assertStaticAgentEntry(await bundled.loadAgentEntry(), "bundled agent entry");
  }
  if (bundled?.agentConfig !== undefined && bundled.hostMetadata !== undefined) {
    return {
      agentConfig: bundled.agentConfig,
      agentName: bundled.agentConfig.name ?? bundled.hostMetadata.agentName,
      hostMetadata: bundled.hostMetadata,
    };
  }
  throw new LoadAgentEntryError(
    "Compiled agent entry is unavailable without an app root or bundled compiled artifacts.",
    "bundled agent entry",
  );
}

export async function loadHostMetadata(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<HostBuildMetadata> {
  const source = input.compiledArtifactsSource;
  if (source.kind === "memory" && source.hostMetadata !== undefined) {
    return source.hostMetadata;
  }
  if (source.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    const meta = bundled?.hostMetadata ?? bundled?.agentEntry?.hostMetadata;
    if (meta !== undefined) return meta;
    throw new LoadAgentEntryError(
      "Compiled host metadata is unavailable without bundled compiled artifacts.",
      "bundled agent entry",
    );
  }
  return (await loadStaticAgentEntry(input)).hostMetadata;
}

export async function loadModelMetadata(
  source: RuntimeCompiledArtifactsSource,
): Promise<ModelMetadata> {
  if (source.kind === "memory") return source.modelMetadata;
  if (source.kind === "bundled") {
    const metadata = readBundledCompiledArtifacts()?.modelMetadata;
    if (metadata !== undefined) return metadata;
    return {
      fetchedAt: null,
      kind: "eve-model-metadata",
      models: [],
      providerAliases: {},
      version: 1,
    };
  }
  const path = resolveRuntimeCompilerArtifactPaths(source.appRoot).modelMetadataPath;
  try {
    return modelMetadataSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `The compiled artifacts have no model metadata at "${path}". Rebuild with \`eve build\`, or restart \`eve dev\`.`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function loadCompileMetadata(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<CompileMetadata | null> {
  const source = input.compiledArtifactsSource;
  if (source.kind === "memory") return source.metadata;
  if (source.kind === "bundled") return readBundledCompiledArtifacts()?.metadata ?? null;
  const path = resolveRuntimeCompilerArtifactPaths(source.appRoot).compileMetadataPath;
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Partial<CompileMetadata>;
    if (raw.kind !== COMPILE_METADATA_KIND || raw.version !== COMPILE_METADATA_VERSION) {
      throw new CompileMetadataVersionMismatchError(
        `Unsupported compile metadata format at "${path}". Rebuild with \`eve build\`.`,
      );
    }
    if (raw.bundleFormatVersion !== undefined) {
      assertBundleFormatVersion(raw.bundleFormatVersion, path);
    }
    return raw as CompileMetadata;
  } catch (error) {
    if (
      error instanceof CompileMetadataVersionMismatchError ||
      error instanceof IncompatibleBundleFormatError
    )
      throw error;
    return null;
  }
}

export async function resolveRuntimeCompiledArtifactsVersionedCacheKey(
  source: RuntimeCompiledArtifactsSource,
): Promise<string> {
  const baseKey = getRuntimeCompiledArtifactsCacheKey(source);
  let mtimeSuffix = "";
  if (source.kind === "disk") {
    try {
      const mtimeMs = (
        await stat(resolveRuntimeCompilerArtifactPaths(source.appRoot).compileMetadataPath)
      ).mtimeMs;
      mtimeSuffix = `:mtime-${Math.floor(mtimeMs).toString(36)}`;
    } catch {}
  }
  const metadata = await loadCompileMetadata({ compiledArtifactsSource: source });
  const hash = metadata?.discovery.sourceGraphHash;
  const own =
    hash && hash.length > 0 ? `${baseKey}:${hash}${mtimeSuffix}` : `${baseKey}${mtimeSuffix}`;
  if (source.kind !== "disk" || source.scheduleCollectionsSource === undefined) return own;
  return `${own}:host-version=${await resolveRuntimeCompiledArtifactsVersionedCacheKey(source.scheduleCollectionsSource)}`;
}

export async function resolveSessionAgentFromSource(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly nodeId?: string;
}): Promise<SessionAgent> {
  const source = await materializeCompiledArtifactsSource(input.compiledArtifactsSource);
  const session = getActiveRuntimeSession();
  const sourceKey = `${getRuntimeCompiledArtifactsCacheKey(source)}::${input.nodeId ?? ""}`;
  const versionedKey = `${await resolveRuntimeCompiledArtifactsVersionedCacheKey(source)}::${input.nodeId ?? ""}`;
  const cached = session.agentCache.get(versionedKey);
  if (cached !== undefined) return await cached;

  const previousKey = session.agentCacheKeyBySourceKey.get(sourceKey);
  if (previousKey !== undefined && previousKey !== versionedKey) {
    session.agentCache.delete(previousKey);
  }
  const pending = (async () => {
    const [{ sessionAgentFromConfig }, entry] = await Promise.all([
      import("#hosts/runtime/session-agent-from-config.js"),
      loadStaticAgentEntry({ compiledArtifactsSource: source }),
    ]);
    let agentConfig = entry.agentConfig;
    const stampSchedules = (
      schedules: RuntimeAgentDefinition["schedules"],
      application: string,
    ): void => {
      if (schedules === undefined) return;
      for (const [collection, def] of Object.entries(schedules)) {
        if (def !== null && typeof def === "object") {
          stampScheduleCollectionSource(def, {
            application,
            collection,
            logicalPath: `schedules/${collection}.ts`,
            sourceId: `schedules/${collection}.ts`,
          });
        }
      }
    };
    stampSchedules(agentConfig.schedules, entry.agentName);
    if (source.kind === "disk" && source.scheduleCollectionsSource !== undefined) {
      if (
        source.scheduleCollectionsSource.kind === "disk" &&
        source.scheduleCollectionsSource.scheduleCollectionsSource !== undefined
      ) {
        throw new Error(
          "A scheduleCollectionsSource cannot itself name a scheduleCollectionsSource.",
        );
      }
      const hostEntry = await loadStaticAgentEntry({
        compiledArtifactsSource: source.scheduleCollectionsSource,
      });
      stampSchedules(hostEntry.agentConfig.schedules, hostEntry.agentName);
      if (agentConfig.schedules !== undefined && hostEntry.agentConfig.schedules !== undefined) {
        const hostSchedules = hostEntry.agentConfig.schedules;
        const merged: Record<string, (typeof agentConfig.schedules)[string]> = {};
        for (const collection of Object.keys(agentConfig.schedules)) {
          const hostDef = hostSchedules[collection];
          if (hostDef !== undefined) {
            if (hostDef !== null && typeof hostDef === "object") {
              const bound = { ...hostDef };
              stampScheduleCollectionSource(bound, {
                application: hostEntry.agentName,
                collection,
                logicalPath: `schedules/${collection}.ts`,
                sourceId: `schedules/${collection}.ts`,
              });
              markMountedHostScheduleCollection(bound);
              merged[collection] = bound;
            } else {
              merged[collection] = hostDef;
            }
          }
        }
        agentConfig = {
          ...agentConfig,
          schedules: merged,
        };
      }
    }
    const deploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
    const revision = deploymentId ? `deployment:${deploymentId}` : versionedKey;
    const appRoot =
      getRuntimeCompiledArtifactsSandboxAppRoot(source) ?? entry.hostMetadata?.appRoot;
    return sessionAgentFromConfig(agentConfig, {
      ...(appRoot !== undefined && { appRoot }),
      compiledArtifactsSource: source,
      ...(entry.hostMetadata !== undefined && { hostMetadata: entry.hostMetadata }),
      id: source.agentId ?? agentConfig.id ?? entry.agentName,
      modelMetadata: () => loadModelMetadata(source),
      name: agentConfig.name ?? entry.agentName,
      ...(input.nodeId !== undefined && { nodeId: input.nodeId }),
      preparedArtifacts: () =>
        source.kind === "memory"
          ? (source.sandboxPreparedArtifacts ?? null)
          : source.kind === "bundled"
            ? (readBundledCompiledArtifacts()?.sandboxPreparedArtifacts ?? null)
            : null,
      revision,
    });
  })();
  session.agentCache.set(versionedKey, pending);
  session.agentCacheKeyBySourceKey.set(sourceKey, versionedKey);
  pending.catch(() => {
    if (session.agentCache.get(versionedKey) === pending) session.agentCache.delete(versionedKey);
  });
  return await pending;
}

function assertStaticAgentEntry(value: unknown, path: string): StaticAgentEntry {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<StaticAgentEntry>).agentName === "string" &&
    typeof (value as Partial<StaticAgentEntry>).agentConfig === "object" &&
    (value as Partial<StaticAgentEntry>).agentConfig !== null &&
    typeof (value as Partial<StaticAgentEntry>).hostMetadata === "object" &&
    (value as Partial<StaticAgentEntry>).hostMetadata !== null
  ) {
    return value as StaticAgentEntry;
  }
  throw new LoadAgentEntryError(
    `Expected "${path}" to export a valid compiled eve agent entry.`,
    path,
  );
}

function createFileImportSpecifier(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  if (/^[A-Za-z]:\//.test(normalized)) return `file:///${encodeURI(normalized)}`;
  if (normalized.startsWith("/")) return `file://${encodeURI(normalized)}`;
  return normalized;
}
