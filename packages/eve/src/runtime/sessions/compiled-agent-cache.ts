import { pathToFileURL } from "node:url";

import type { CompiledModuleMap } from "#compiler/module-map.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { materializeCompiledArtifactsSource } from "#runtime/compiled-artifacts-override.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#runtime/cache-key.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import {
  getRuntimeCompiledArtifactsCacheKey,
  type RuntimeCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import {
  collectResolvedChannels,
  getResolvedRuntimeAgentNode,
  type AgentNodeBundle,
} from "#runtime/graph.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { loadModelMetadata } from "#runtime/loaders/model-metadata.js";
import { loadCompiledModuleMap } from "#runtime/loaders/module-map.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import { declared, type ResolvedScheduleCollection } from "#runtime/types.js";
import { getActiveRuntimeSession } from "#runtime/sessions/runtime-session.js";

export interface CompiledRuntimeAgentBundle extends AgentNodeBundle {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly moduleMap: CompiledModuleMap;
}

const isCacheDisabled = process.env.EVE_DISABLE_AGENT_CACHE === "1";
const nodeBundlesByFullBundle = new WeakMap<
  CompiledRuntimeAgentBundle,
  Map<string, CompiledRuntimeAgentBundle>
>();

async function loadFullBundle(
  source: RuntimeCompiledArtifactsSource,
): Promise<CompiledRuntimeAgentBundle> {
  const [manifest, moduleMap] = await Promise.all([
    loadCompiledManifest({ compiledArtifactsSource: source }),
    source.kind === "disk" && source.moduleMapLoaderPath !== undefined
      ? (
          (await import(
            pathToFileURL(source.moduleMapLoaderPath).href
          )) as typeof import("#internal/authored-module-map-loader.js")
        ).loadCompiledModuleMapFromAuthoredSource({ compiledArtifactsSource: source })
      : loadCompiledModuleMap({ compiledArtifactsSource: source }),
  ]);
  const graph = await resolveRuntimeAgentGraph({
    hostScheduleCollections: await loadHostScheduleCollections(source),
    manifest,
    moduleMap,
  });
  let modelMetadata: Promise<ModelMetadata> | undefined;
  return {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: collectResolvedChannels(graph) }),
    compiledArtifactsSource: source,
    graph,
    modelMetadata: () => {
      modelMetadata ??= loadModelMetadata(source).catch((error: unknown) => {
        modelMetadata = undefined;
        throw error;
      });
      return modelMetadata;
    },
    moduleMap,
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
