import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import type { AgentSpec } from "#agent-graph/spec.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { compileAgentSpec } from "#compiler/normalize-manifest.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { collectResolvedChannels, type AgentGraph } from "#runtime/graph.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";

export async function buildAgentGraph(spec: AgentSpec): Promise<AgentGraph> {
  const appRoot = resolve(spec.appRoot ?? process.cwd());
  const graphId = `agent-graph:${randomUUID()}`;
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(appRoot);
  const [{ manifest, moduleMap }, modelMetadata] = await Promise.all([
    runWithInProcessCompile(() => compileAgentSpec(spec, { modelCatalog })),
    modelCatalog.loadModelMetadata(),
  ]);
  const resolvedGraph = await resolveRuntimeAgentGraph({
    inlineLiveModels: true,
    manifest,
    moduleMap,
  });
  let preparedArtifacts: SandboxPreparedArtifactsManifest | null = null;
  let prewarmPromise: Promise<void> | undefined;
  return {
    adapterRegistry: createRuntimeAdapterRegistry({
      channels: collectResolvedChannels(resolvedGraph),
    }),
    appRoot,
    channelRoutes: manifest.channelRoutes,
    id: graphId,
    modelMetadata: async () => modelMetadata,
    nodesByNodeId: resolvedGraph.nodesByNodeId,
    prepareSandboxes: () => {
      prewarmPromise ??= import("#execution/sandbox/prewarm.js")
        .then(({ prewarmAppSandboxes }) =>
          prewarmAppSandboxes({
            appRoot,
            loadAgentGraph: async () => resolvedGraph,
            preparedArtifactStore: {
              async write({ entries }) {
                preparedArtifacts = createSandboxPreparedArtifactsManifest(entries);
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
    root: resolvedGraph.root,
    sandboxPreparedArtifacts: () => preparedArtifacts,
  };
}
