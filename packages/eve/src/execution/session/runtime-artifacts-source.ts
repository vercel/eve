import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { parseModelMetadata, type ModelMetadata } from "#compiler/model-catalog.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import {
  createRuntimeSession,
  getActiveRuntimeSession,
  setRuntimeSessionCompiledArtifacts,
  withRuntimeSession,
} from "#execution/session/runtime-session.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { markMountedHostScheduleCollection } from "#schedules/tools/layers.js";
import { assertBundleFormatVersion, IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { resolveAppRootPaths } from "#shared/portable-app-root.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { stampScheduleCollectionSource } from "#shared/schedule-collection-definition.js";

export type RuntimeCompiledArtifactsSource =
  | RuntimeBundledCompiledArtifactsSource
  | RuntimeDiskCompiledArtifactsSource
  | RuntimeMemoryCompiledArtifactsSource;

interface SourceIdentity {
  readonly agentId?: string;
  readonly legacyAgentNames?: readonly string[];
}

export interface RuntimeMemoryCompiledArtifactsSource extends SourceIdentity {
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

export interface RuntimeBundledCompiledArtifactsSource extends SourceIdentity {
  readonly kind: "bundled";
  readonly sandboxScope?: string;
}

export interface RuntimeDiskCompiledArtifactsSource extends SourceIdentity {
  readonly appRoot: string;
  readonly kind: "disk";
  readonly materializationRef?: string;
  readonly sandboxAppRoot?: string;
  readonly sandboxScope?: string;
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
  readonly hostedAgentId?: string;
  readonly hostedLegacyAgentNames?: readonly string[];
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

export const EMPTY_MODEL_METADATA: ModelMetadata = {
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
};

export const createBundledRuntimeCompiledArtifactsSource = (
  sandboxScope?: string,
  options: {
    readonly agentId?: string;
    readonly legacyAgentNames?: readonly string[];
  } = {},
): RuntimeBundledCompiledArtifactsSource => ({
  kind: "bundled",
  ...(options.agentId !== undefined && { agentId: options.agentId }),
  ...(options.legacyAgentNames !== undefined && { legacyAgentNames: options.legacyAgentNames }),
  ...(sandboxScope !== undefined && { sandboxScope }),
});

export const createDiskRuntimeCompiledArtifactsSource = (
  appRoot: string,
  options: {
    readonly agentId?: string;
    readonly sandboxAppRoot?: string;
    readonly sandboxScope?: string;
  } = {},
): RuntimeDiskCompiledArtifactsSource => ({
  appRoot,
  kind: "disk",
  ...(options.agentId !== undefined && { agentId: options.agentId }),
  ...(options.sandboxAppRoot !== undefined && { sandboxAppRoot: options.sandboxAppRoot }),
  ...(options.sandboxScope !== undefined && { sandboxScope: options.sandboxScope }),
});

export const createMemoryRuntimeCompiledArtifactsSource = (
  input: Omit<RuntimeMemoryCompiledArtifactsSource, "kind">,
): RuntimeMemoryCompiledArtifactsSource => ({ ...input, kind: "memory" });

export const getRuntimeCompiledArtifactsSandboxAppRoot = (
  source: RuntimeCompiledArtifactsSource,
): string | undefined =>
  source.kind === "disk" || source.kind === "memory"
    ? (source.sandboxAppRoot ?? source.appRoot)
    : undefined;

export function getRuntimeCompiledArtifactsCacheKey(
  source: RuntimeCompiledArtifactsSource,
): string {
  const agent = source.agentId === undefined ? "" : `:agent=${encodeURIComponent(source.agentId)}`;
  const legacy =
    source.legacyAgentNames === undefined
      ? ""
      : `:legacy=${source.legacyAgentNames.map(encodeURIComponent).join(",")}`;
  if (source.kind === "memory") return `memory:${source.id}${agent}${legacy}`;
  if (source.kind !== "disk") return `bundled${agent}${legacy}`;
  const base = `disk:${source.appRoot}${agent}${legacy}`;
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

export const installBundledCompiledArtifacts = (input: BundledCompiledArtifacts): void =>
  setRuntimeSessionCompiledArtifacts(getActiveRuntimeSession(), { ...input });

export async function withBundledCompiledArtifacts<T>(
  input: WithBundledCompiledArtifactsInput,
  fn: () => Promise<T> | T,
): Promise<T> {
  return await withRuntimeSession(
    createRuntimeSession(input.sessionId ?? "bundled-compiled-artifacts"),
    async () => {
      installBundledCompiledArtifacts(input);
      return await fn();
    },
  );
}

export const readBundledCompiledArtifacts = (): BundledCompiledArtifacts | null =>
  getActiveRuntimeSession().compiledArtifacts;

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

export const installCompiledArtifactsOverride = (override: CompiledArtifactsOverride): void => {
  (globalThis as OverrideHolder)[OVERRIDE_KEY] = override;
};

export const readCompiledArtifactsOverride = (): CompiledArtifactsOverride | undefined =>
  (globalThis as OverrideHolder)[OVERRIDE_KEY];

export async function materializeCompiledArtifactsSource(
  source: RuntimeCompiledArtifactsSource,
): Promise<RuntimeCompiledArtifactsSource> {
  if (source.kind !== "disk" || source.materializationRef === undefined) return source;
  const { materializedSources } = getActiveRuntimeSession();
  const key = `${source.materializationRef}|${getRuntimeCompiledArtifactsCacheKey(source)}`;
  const existing = materializedSources.get(key);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const override = readCompiledArtifactsOverride();
    if (override === undefined) {
      throw new Error(
        `Compiled artifacts "${source.materializationRef}" need a materializer, but none is installed.`,
      );
    }
    const returned =
      (await override.materialize({ ...source, materializationRef: source.materializationRef! })) ??
      source;
    const sandboxScope = returned.sandboxScope ?? source.sandboxScope;
    const scheduleCollectionsSource =
      returned.scheduleCollectionsSource ?? source.scheduleCollectionsSource;
    const { legacyAgentNames: _legacyAgentNames, ...returnedWithoutLegacy } = returned;
    const materialized: RuntimeDiskCompiledArtifactsSource = {
      ...returnedWithoutLegacy,
      ...(sandboxScope !== undefined && { sandboxScope }),
      ...(scheduleCollectionsSource !== undefined && { scheduleCollectionsSource }),
      ...(source.agentId !== undefined && { agentId: source.agentId }),
    };
    return materialized.scheduleCollectionsSource !== undefined ||
      readBundledCompiledArtifacts() === null
      ? materialized
      : {
          ...materialized,
          scheduleCollectionsSource: createBundledRuntimeCompiledArtifactsSource(
            materialized.sandboxScope,
          ),
        };
  })();
  materializedSources.set(key, pending);
  pending.catch(() => {
    if (materializedSources.get(key) === pending) materializedSources.delete(key);
  });
  return pending;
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
  if (bundled?.agentEntry !== undefined)
    return assertStaticAgentEntry(bundled.agentEntry, "bundled agent entry");
  if (bundled?.loadAgentEntry !== undefined)
    return assertStaticAgentEntry(await bundled.loadAgentEntry(), "bundled agent entry");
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
  if (source.kind === "memory" && source.hostMetadata !== undefined) return source.hostMetadata;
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
  if (source.kind === "bundled")
    return readBundledCompiledArtifacts()?.modelMetadata ?? EMPTY_MODEL_METADATA;
  const path = resolveRuntimeCompilerArtifactPaths(source.appRoot).modelMetadataPath;
  try {
    return parseModelMetadata(JSON.parse(await readFile(path, "utf8")));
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
    if (raw.bundleFormatVersion !== undefined)
      assertBundleFormatVersion(raw.bundleFormatVersion, path);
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
      mtimeSuffix = `:mtime-${Math.floor((await stat(resolveRuntimeCompilerArtifactPaths(source.appRoot).compileMetadataPath)).mtimeMs).toString(36)}`;
    } catch {}
  }
  const hash = (await loadCompileMetadata({ compiledArtifactsSource: source }))?.discovery
    .sourceGraphHash;
  const own = hash ? `${baseKey}:${hash}${mtimeSuffix}` : `${baseKey}${mtimeSuffix}`;
  return source.kind === "disk" && source.scheduleCollectionsSource !== undefined
    ? `${own}:host-version=${await resolveRuntimeCompiledArtifactsVersionedCacheKey(source.scheduleCollectionsSource)}`
    : own;
}

function scheduleCollectionNameOf(slug: string, def: object): string {
  const id = Reflect.get(def, "id");
  return typeof id === "string" && id.length > 0 ? id : slug;
}

function stampSchedules(schedules: RuntimeAgentDefinition["schedules"], application: string): void {
  for (const [slug, def] of Object.entries(schedules ?? {})) {
    if (def !== null && typeof def === "object") {
      stampScheduleCollectionSource(def, {
        application,
        collection: scheduleCollectionNameOf(slug, def),
        logicalPath: `schedules/${slug}.ts`,
        sourceId: `schedules/${slug}.ts`,
      });
    }
  }
}

export async function resolveSessionAgentFromSource(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: string;
}): Promise<SessionAgent> {
  const materialized = await materializeCompiledArtifactsSource(input.compiledArtifactsSource);
  const bundled =
    materialized.kind === "bundled" && materialized.agentId === undefined
      ? readBundledCompiledArtifacts()
      : null;
  const source =
    bundled?.hostedAgentId === undefined
      ? materialized
      : {
          ...materialized,
          agentId: bundled.hostedAgentId,
          ...(bundled.hostedLegacyAgentNames !== undefined &&
            materialized.legacyAgentNames === undefined && {
              legacyAgentNames: bundled.hostedLegacyAgentNames,
            }),
        };
  const session = getActiveRuntimeSession();
  const useCache = input.dynamicSubagentAgentConfig === undefined;
  const sourceKey = `${getRuntimeCompiledArtifactsCacheKey(source)}::${input.nodeId ?? ""}`;
  const baseRevision = await resolveRuntimeCompiledArtifactsVersionedCacheKey(source);
  const versionedKey = `${baseRevision}::${input.nodeId ?? ""}`;
  if (useCache) {
    const cached = session.agentCache.get(versionedKey);
    if (cached !== undefined) return await cached;
    const previousKey = session.agentCacheKeyBySourceKey.get(sourceKey);
    if (previousKey !== undefined && previousKey !== versionedKey)
      session.agentCache.delete(previousKey);
  }

  const pending = (async () => {
    const [{ sessionAgentFromConfig }, entry] = await Promise.all([
      import("#hosts/runtime/lower-agent-config.js"),
      loadStaticAgentEntry({ compiledArtifactsSource: source }),
    ]);
    let agentConfig = entry.agentConfig;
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
      if (agentConfig.schedules !== undefined) {
        const hostSchedules = hostEntry.agentConfig.schedules ?? {};
        const merged: Record<string, (typeof agentConfig.schedules)[string]> = {};
        for (const collection of Object.keys(agentConfig.schedules)) {
          const hostDef = hostSchedules[collection];
          if (hostDef === undefined) continue;
          if (hostDef !== null && typeof hostDef === "object") {
            const bound = { ...hostDef };
            stampScheduleCollectionSource(bound, {
              application: hostEntry.agentName,
              collection: scheduleCollectionNameOf(collection, bound),
              logicalPath: `schedules/${collection}.ts`,
              sourceId: `schedules/${collection}.ts`,
            });
            markMountedHostScheduleCollection(bound);
            merged[collection] = bound;
          } else {
            merged[collection] = hostDef;
          }
        }
        agentConfig = { ...agentConfig, schedules: merged };
      }
    }
    const deploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
    const appRoot =
      getRuntimeCompiledArtifactsSandboxAppRoot(source) ?? entry.hostMetadata?.appRoot;
    const isRootNode = input.nodeId === undefined || input.nodeId === ROOT_RUNTIME_AGENT_NODE_ID;
    return sessionAgentFromConfig(agentConfig, {
      ...(appRoot !== undefined && { appRoot }),
      compiledArtifactsSource: source,
      ...(input.dynamicSubagentAgentConfig !== undefined && {
        dynamicSubagentAgentConfig: input.dynamicSubagentAgentConfig,
      }),
      ...(entry.hostMetadata !== undefined && { hostMetadata: entry.hostMetadata }),
      id: source.agentId ?? agentConfig.id ?? entry.agentName,
      modelMetadata: () => loadModelMetadata(source),
      ...(isRootNode && { name: agentConfig.name ?? entry.agentName }),
      ...(input.nodeId !== undefined && { nodeId: input.nodeId }),
      ...(source.kind !== "disk" && {
        preparedArtifacts: () =>
          source.kind === "memory"
            ? (source.sandboxPreparedArtifacts ?? null)
            : (readBundledCompiledArtifacts()?.sandboxPreparedArtifacts ?? null),
      }),
      revision: deploymentId ? `deployment:${deploymentId}` : baseRevision,
    });
  })();
  if (useCache) {
    session.agentCache.set(versionedKey, pending);
    session.agentCacheKeyBySourceKey.set(sourceKey, versionedKey);
    pending.catch(() => {
      if (session.agentCache.get(versionedKey) === pending) session.agentCache.delete(versionedKey);
    });
  }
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
  return normalized.startsWith("/") ? `file://${encodeURI(normalized)}` : normalized;
}
