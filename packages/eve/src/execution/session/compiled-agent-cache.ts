import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { materializeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-override.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#compiler/resolve/cache-key.js";
import { createRuntimeAdapterRegistry } from "#channel/registry.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeCompiledArtifactsSource,
} from "#compiler/resolve/compiled-artifacts-source.js";
import {
  collectResolvedChannels,
  getResolvedRuntimeAgentNode,
  type AgentNodeBundle,
  type ResolvedAgentGraphBundle,
} from "#compiler/resolve/graph.js";
import {
  loadBundledAgentEntry,
  readBundledCompiledArtifacts,
} from "#compiler/resolve/bundled-artifacts.js";
import { loadModelMetadata } from "#compiler/resolve/model-metadata.js";
import { declared, type ResolvedScheduleCollection } from "#compiler/types.js";
import { getActiveRuntimeSession } from "#execution/session/runtime-session.js";

export interface CompiledRuntimeAgentBundle extends AgentNodeBundle {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}

const isCacheDisabled = process.env.EVE_DISABLE_AGENT_CACHE === "1";
const nodeBundlesByFullBundle = new WeakMap<
  CompiledRuntimeAgentBundle,
  Map<string, CompiledRuntimeAgentBundle>
>();

async function loadGraphAndMetadata(
  source: RuntimeCompiledArtifactsSource,
  hostScheduleCollections: ReadonlyMap<string, ResolvedScheduleCollection> | undefined,
): Promise<{
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
}> {
  if (source.kind === "memory") {
    return { graph: source.graph, hostMetadata: source.hostMetadata };
  }
  if (source.kind === "bundled" && hostScheduleCollections === undefined) {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.graph !== undefined && bundled.hostMetadata !== undefined) {
      return { graph: bundled.graph, hostMetadata: bundled.hostMetadata };
    }
  }
  const entry = await loadBundledAgentEntry({ compiledArtifactsSource: source });
  return {
    graph: await entry.buildGraph({ hostScheduleCollections }),
    hostMetadata: entry.hostMetadata,
  };
}

async function loadFullBundle(
  source: RuntimeCompiledArtifactsSource,
): Promise<CompiledRuntimeAgentBundle> {
  const { graph, hostMetadata } = await loadGraphAndMetadata(
    source,
    await loadHostScheduleCollections(source),
  );
  let modelMetadata: Promise<ModelMetadata> | undefined;
  return {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: collectResolvedChannels(graph) }),
    compiledArtifactsSource: source,
    extensionMounts: hostMetadata.extensionMounts,
    graph,
    hostMetadata,
    modelMetadata: () => {
      modelMetadata ??= loadModelMetadata(source).catch((error: unknown) => {
        modelMetadata = undefined;
        throw error;
      });
      return modelMetadata;
    },
    resolvedAgent: graph.root.agent,
    subagentRegistry: graph.root.subagentRegistry,
    toolRegistry: graph.root.toolRegistry,
    turnAgent: graph.root.turnAgent,
  };
}

async function loadHostScheduleCollections(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<ReadonlyMap<string, ResolvedScheduleCollection> | undefined> {
  if (compiledArtifactsSource.kind !== "disk") return undefined;
  const hostSource = compiledArtifactsSource.scheduleCollectionsSource;
  if (hostSource === undefined) return undefined;
  if (hostSource.kind === "disk" && hostSource.scheduleCollectionsSource !== undefined) {
    throw new Error("A scheduleCollectionsSource cannot itself name a scheduleCollectionsSource.");
  }

  const host = await getOrLoadFullBundle(hostSource);
  return new Map(declared(host.resolvedAgent, "schedules").map((entry) => [entry.name, entry]));
}

async function getOrLoadFullBundle(
  requested: RuntimeCompiledArtifactsSource,
): Promise<CompiledRuntimeAgentBundle> {
  const source = await materializeCompiledArtifactsSource(requested);

  if (isCacheDisabled) return loadFullBundle(source);

  const session = getActiveRuntimeSession();
  const sourceKey = getRuntimeCompiledArtifactsCacheKey(source);
  const cacheKey = await resolveRuntimeCompiledArtifactsVersionedCacheKey(source);
  const previousKey = session.bundleCacheKeyBySourceKey.get(sourceKey);
  if (previousKey !== undefined && previousKey !== cacheKey)
    session.bundleCache.delete(previousKey);
  session.bundleCacheKeyBySourceKey.set(sourceKey, cacheKey);

  const cached = session.bundleCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const pending = loadFullBundle(source).catch((error) => {
    session.bundleCache.delete(cacheKey);
    if (session.bundleCacheKeyBySourceKey.get(sourceKey) === cacheKey) {
      session.bundleCacheKeyBySourceKey.delete(sourceKey);
    }
    throw error;
  });
  session.bundleCache.set(cacheKey, pending);
  return pending;
}

export async function getCompiledRuntimeAgentBundle(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly nodeId?: string;
}): Promise<CompiledRuntimeAgentBundle> {
  const fullBundle = await getOrLoadFullBundle(input.compiledArtifactsSource);
  if (input.nodeId === undefined) return fullBundle;

  let byNode = nodeBundlesByFullBundle.get(fullBundle);
  if (byNode === undefined) {
    byNode = new Map();
    nodeBundlesByFullBundle.set(fullBundle, byNode);
  }
  const existing = byNode.get(input.nodeId);
  if (existing !== undefined) return existing;

  const node = getResolvedRuntimeAgentNode(fullBundle.graph, input.nodeId);
  const nodeBundle: CompiledRuntimeAgentBundle = {
    ...fullBundle,
    graph: { nodesByNodeId: fullBundle.graph.nodesByNodeId, root: node },
    nodeId: input.nodeId,
    resolvedAgent: node.agent,
    subagentRegistry: node.subagentRegistry,
    toolRegistry: node.toolRegistry,
    turnAgent: node.turnAgent,
  };
  byNode.set(input.nodeId, nodeBundle);
  return nodeBundle;
}
