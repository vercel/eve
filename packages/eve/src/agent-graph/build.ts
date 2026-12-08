import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { AgentSpec } from "#agent-graph/spec.js";
import type { CompiledChannelRoutePlan } from "#compiler/manifest.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { compileAgentSpec } from "#compiler/normalize-manifest.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { bindLiveRuntimeModelsToOwner } from "#runtime/agent/resolve-model.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  type RuntimeMemoryCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import {
  collectResolvedChannels,
  type AgentGraph,
  type ResolvedAgentGraphBundle,
} from "#runtime/graph.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";

export function createPrewarmedAgentGraph(input: {
  readonly appRoot: string;
  readonly channelRoutes: CompiledChannelRoutePlan;
  readonly compiledArtifactsSource: RuntimeMemoryCompiledArtifactsSource;
  readonly id: string;
  readonly modelMetadata: ModelMetadata;
  readonly moduleGraph?: AuthoredModuleGraph;
  readonly moduleMap?: CompiledModuleMap;
  readonly resolvedGraph: ResolvedAgentGraphBundle;
}): AgentGraph {
  let preparedArtifacts: SandboxPreparedArtifactsManifest | null = null;
  let prewarmPromise: Promise<void> | undefined;
  const graph: AgentGraph = {
    adapterRegistry: createRuntimeAdapterRegistry({
      channels: collectResolvedChannels(input.resolvedGraph),
    }),
    appRoot: input.appRoot,
    channelRoutes: input.channelRoutes,
    compiledArtifactsSource: input.compiledArtifactsSource,
    id: input.id,
    modelMetadata: async () => input.modelMetadata,
    ...(input.moduleMap !== undefined && { moduleMap: input.moduleMap }),
    nodesByNodeId: input.resolvedGraph.nodesByNodeId,
    prepareSandboxes: () => {
      prewarmPromise ??= import("#execution/sandbox/prewarm.js")
        .then(({ prewarmAppSandboxes }) =>
          prewarmAppSandboxes({
            appRoot: input.appRoot,
            compiledArtifactsSource: input.compiledArtifactsSource,
            loadAgentGraph: async () => input.resolvedGraph,
            moduleGraph: input.moduleGraph,
            preparedArtifactStore: {
              async write({ entries }) {
                const manifest = createSandboxPreparedArtifactsManifest(entries);
                preparedArtifacts = manifest;
                input.compiledArtifactsSource.sandboxPreparedArtifacts = manifest;
              },
            },
          }),
        )
        .catch((error: unknown) => {
          prewarmPromise = undefined;
          throw error;
        });
      return prewarmPromise;
    },
    root: input.resolvedGraph.root,
    sandboxPreparedArtifacts: () =>
      input.compiledArtifactsSource.sandboxPreparedArtifacts ?? preparedArtifacts,
  };
  const liveModelIds: string[] = [];
  for (const node of input.resolvedGraph.nodesByNodeId.values()) {
    const model = node.turnAgent.model;
    if (model !== undefined && "liveModelId" in model && model.liveModelId !== undefined) {
      liveModelIds.push(model.liveModelId);
    }
    const compModel = node.agent.config?.compaction?.model as { liveModelId?: string } | undefined;
    if (compModel?.liveModelId !== undefined) liveModelIds.push(compModel.liveModelId);
  }
  bindLiveRuntimeModelsToOwner(graph, liveModelIds);
  return graph;
}

export async function buildAgentGraph(
  spec: AgentSpec,
  options: { readonly sourcePrefix?: string } = {},
): Promise<AgentGraph> {
  const appRoot = resolve(spec.appRoot ?? process.cwd());
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(appRoot);
  const [{ manifest, moduleMap }, modelMetadata] = await Promise.all([
    runWithInProcessCompile(() =>
      compileAgentSpec(spec, {
        modelCatalog,
        ...(options.sourcePrefix !== undefined && { sourcePrefix: options.sourcePrefix }),
      }),
    ),
    modelCatalog.loadModelMetadata(),
  ]);
  const resolvedGraph = await resolveRuntimeAgentGraph({
    inlineLiveModels: true,
    manifest,
    moduleMap,
  });
  const graphId = `agent-graph:${randomUUID()}`;
  const compiledArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
    appRoot,
    id: graphId,
    manifest,
    metadata: null,
    modelMetadata,
    moduleMap,
  });
  return createPrewarmedAgentGraph({
    appRoot,
    channelRoutes: manifest.channelRoutes,
    compiledArtifactsSource,
    id: graphId,
    modelMetadata,
    moduleMap,
    resolvedGraph,
  });
}
