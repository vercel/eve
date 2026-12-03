import { pathToFileURL } from "node:url";

import type { CompiledModuleMap } from "#compiler/module-map.js";
import { resolvePackageSourceFilePath } from "#internal/application/package.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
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
import { getActiveRuntimeSession } from "#runtime/sessions/runtime-session.js";

export interface CompiledRuntimeAgentBundle extends AgentNodeBundle {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly moduleMap: CompiledModuleMap;
}

const isCacheDisabled = process.env.EVE_DISABLE_AGENT_CACHE === "1";
const DEV_SNAPSHOT_RE = /\/\.eve\/(?:eval-servers\/[^/]+\/)?dev-runtime\/snapshots\//;
const nodeBundlesByFullBundle = new WeakMap<
  CompiledRuntimeAgentBundle,
  Map<string, CompiledRuntimeAgentBundle>
>();

function normalizeArtifactsSource(
  source: RuntimeCompiledArtifactsSource,
): RuntimeCompiledArtifactsSource {
  if (
    source.kind !== "disk" ||
    source.moduleMapLoaderPath !== undefined ||
    !DEV_SNAPSHOT_RE.test(source.appRoot.replaceAll("\\", "/"))
  ) {
    return source;
  }
  return {
    ...source,
    moduleMapLoaderPath: resolvePackageSourceFilePath("src/internal/authored-module-map-loader.ts"),
  };
}

async function loadFullBundle(
  source: RuntimeCompiledArtifactsSource,
): Promise<CompiledRuntimeAgentBundle> {
  const normalized = normalizeArtifactsSource(source);
  const [manifest, moduleMap] = await Promise.all([
    loadCompiledManifest({ compiledArtifactsSource: normalized }),
    normalized.kind === "disk" && normalized.moduleMapLoaderPath !== undefined
      ? (
          (await import(
            pathToFileURL(normalized.moduleMapLoaderPath).href
          )) as typeof import("#internal/authored-module-map-loader.js")
        ).loadCompiledModuleMapFromAuthoredSource({ compiledArtifactsSource: normalized })
      : loadCompiledModuleMap({ compiledArtifactsSource: normalized }),
  ]);
  const graph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
  let modelMetadata: Promise<ModelMetadata> | undefined;
  return {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: collectResolvedChannels(graph) }),
    compiledArtifactsSource: normalized,
    graph,
    modelMetadata: () => {
      modelMetadata ??= loadModelMetadata(normalized).catch((error: unknown) => {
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

async function getOrLoadFullBundle(
  source: RuntimeCompiledArtifactsSource,
): Promise<CompiledRuntimeAgentBundle> {
  const normalized = normalizeArtifactsSource(source);
  if (isCacheDisabled) return loadFullBundle(normalized);

  const session = getActiveRuntimeSession();
  const sourceKey = getRuntimeCompiledArtifactsCacheKey(normalized);
  const cacheKey = await resolveRuntimeCompiledArtifactsVersionedCacheKey(normalized);
  const previousKey = session.bundleCacheKeyBySourceKey.get(sourceKey);
  if (previousKey !== undefined && previousKey !== cacheKey)
    session.bundleCache.delete(previousKey);
  session.bundleCacheKeyBySourceKey.set(sourceKey, cacheKey);

  const cached = session.bundleCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const pending = loadFullBundle(normalized).catch((error) => {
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
  const full = await getOrLoadFullBundle(input.compiledArtifactsSource);
  if (input.nodeId === undefined) return full;

  let byNode = nodeBundlesByFullBundle.get(full);
  if (byNode === undefined) {
    byNode = new Map();
    nodeBundlesByFullBundle.set(full, byNode);
  }
  const known = byNode.get(input.nodeId);
  if (known !== undefined) return known;
  const node = getResolvedRuntimeAgentNode(full.graph, input.nodeId);
  const bundle: CompiledRuntimeAgentBundle = {
    ...full,
    graph: { nodesByNodeId: full.graph.nodesByNodeId, root: node },
    nodeId: input.nodeId,
    resolvedAgent: node.agent,
    subagentRegistry: node.subagentRegistry,
    toolRegistry: node.toolRegistry,
    turnAgent: node.turnAgent,
  };
  byNode.set(input.nodeId, bundle);
  return bundle;
}

export function clearCompiledRuntimeAgentBundleCache(): void {
  const session = getActiveRuntimeSession();
  session.bundleCache.clear();
  session.bundleCacheKeyBySourceKey.clear();
}
