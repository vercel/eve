import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import {
  computeExtensionModuleMapFingerprint,
  loadCompiledModuleMapFromAuthoredSource,
} from "#internal/authored-module-map-loader.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { collectResolvedChannels, type AgentGraph } from "#runtime/graph.js";
import { loadModelMetadata } from "#runtime/loaders/model-metadata.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly previous?: SessionAgent;
  readonly cacheBust?: string;
}

const loadedModuleState = new WeakMap<
  SessionAgent,
  { readonly fingerprint: string; readonly moduleMap: CompiledModuleMap }
>();

export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const appRoot = options.appRoot ?? dirname(agentRoot);
  const modeKey = `${agentRoot}:${JSON.stringify(options.developmentExtensions ?? null)}:${process.env.EVE_E2E_MODEL ?? ""}`;
  const generationKey = createHash("sha256")
    .update(`${modeKey}:${options.cacheBust ?? "0"}`)
    .digest("hex")
    .slice(0, 12);
  const snapshotRoot = join(appRoot, ".eve", "in-process", generationKey);
  const artifactRoot = join(snapshotRoot, ".eve");

  const { compileResult, compiledArtifactsSource, fingerprint, moduleGraph, moduleMap } =
    await runWithInProcessCompile(async () => {
      const { compileAgentInWorkspace } = await import("#compiler/compile-agent.js");
      const compiled = await compileAgentInWorkspace({
        artifactLocations: { publishedRoot: artifactRoot, writeRoot: artifactRoot },
        developmentExtensions: options.developmentExtensions,
        startPath: agentRoot,
        writeToDisk: false,
      });
      const { manifest, metadata } = compiled.compileResult;
      const modelMetadata: ModelMetadata = compiled.compileResult.modelMetadata ?? {
        fetchedAt: null,
        kind: "eve-model-metadata",
        models: [],
        providerAliases: {},
        version: 1,
      };
      const nextFingerprint = computeExtensionModuleMapFingerprint(manifest, appRoot);
      const prev =
        options.previous === undefined ? undefined : loadedModuleState.get(options.previous);
      const loadedModuleMap =
        prev !== undefined && prev.fingerprint === nextFingerprint
          ? prev.moduleMap
          : await loadCompiledModuleMapFromAuthoredSource({
              authoredAppRoot: appRoot,
              manifest,
              moduleGraph: compiled.moduleGraph,
              runtimeAppRoot: snapshotRoot,
            });
      return {
        compileResult: compiled.compileResult,
        compiledArtifactsSource: createMemoryRuntimeCompiledArtifactsSource({
          appRoot: snapshotRoot,
          id: generationKey,
          manifest,
          metadata,
          modelMetadata,
          moduleMap: loadedModuleMap,
          sandboxAppRoot: appRoot,
        }),
        fingerprint: nextFingerprint,
        moduleGraph: compiled.moduleGraph,
        moduleMap: loadedModuleMap,
      };
    });

  const resolvedGraph = await resolveRuntimeAgentGraph({
    manifest: compileResult.manifest,
    moduleMap,
  });
  let cachedModelMetadata: Promise<ModelMetadata> | undefined;
  let prewarmPromise: Promise<void> | undefined;
  const agentGraph: AgentGraph = {
    adapterRegistry: createRuntimeAdapterRegistry({
      channels: collectResolvedChannels(resolvedGraph),
    }),
    appRoot,
    channelRoutes: compileResult.manifest.channelRoutes,
    compiledArtifactsSource,
    id: `load-agent:${generationKey}`,
    modelMetadata: () => {
      cachedModelMetadata ??= loadModelMetadata(compiledArtifactsSource).catch((error: unknown) => {
        cachedModelMetadata = undefined;
        throw error;
      });
      return cachedModelMetadata;
    },
    moduleMap,
    nodesByNodeId: resolvedGraph.nodesByNodeId,
    prepareSandboxes: () => {
      prewarmPromise ??= import("#execution/sandbox/prewarm.js")
        .then(({ prewarmAppSandboxes }) =>
          prewarmAppSandboxes({
            appRoot,
            compiledArtifactsSource,
            loadAgentGraph: async () => resolvedGraph,
            moduleGraph,
            preparedArtifactStore: {
              async write({ entries }) {
                compiledArtifactsSource.sandboxPreparedArtifacts =
                  createSandboxPreparedArtifactsManifest(entries);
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
  };

  const agent = fromAgentGraph(agentGraph, { runtimeReferenceId: `in-process:${modeKey}` });
  loadedModuleState.set(agent, { fingerprint, moduleMap });
  return agent;
}
