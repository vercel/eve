import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import {
  registerCodeWorkflow,
  type CodeWorkflowFunction as WorkflowFunction,
} from "#execution/in-process/code-workflows.js";
import {
  computeExtensionModuleMapFingerprint,
  loadCompiledModuleMapFromAuthoredSource,
} from "#internal/authored-module-map-loader.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import { loadModelMetadata } from "#runtime/loaders/model-metadata.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";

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
        artifactLocations: {
          publishedRoot: artifactRoot,
          writeRoot: artifactRoot,
        },
        developmentExtensions: options.developmentExtensions,
        startPath: agentRoot,
        writeToDisk: false,
      });
      const modelMetadata: ModelMetadata = compiled.compileResult.modelMetadata ?? {
        fetchedAt: null,
        kind: "eve-model-metadata",
        models: [],
        providerAliases: {},
        version: 1,
      };
      const provisionalArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
        appRoot: snapshotRoot,
        id: generationKey,
        manifest: compiled.compileResult.manifest,
        metadata: compiled.compileResult.metadata,
        modelMetadata,
        sandboxAppRoot: appRoot,
      });
      const nextFingerprint = computeExtensionModuleMapFingerprint(
        compiled.compileResult.manifest,
        appRoot,
      );
      const prevState =
        options.previous === undefined ? undefined : loadedModuleState.get(options.previous);
      const loadedModuleMap =
        prevState !== undefined && prevState.fingerprint === nextFingerprint
          ? prevState.moduleMap
          : await loadCompiledModuleMapFromAuthoredSource({
              authoredAppRoot: appRoot,
              compiledArtifactsSource: provisionalArtifactsSource,
              manifest: compiled.compileResult.manifest,
              moduleGraph: compiled.moduleGraph,
            });
      const memoryArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
        appRoot: snapshotRoot,
        id: generationKey,
        manifest: compiled.compileResult.manifest,
        metadata: compiled.compileResult.metadata,
        modelMetadata,
        moduleMap: loadedModuleMap,
        sandboxAppRoot: appRoot,
      });
      return {
        compileResult: compiled.compileResult,
        compiledArtifactsSource: memoryArtifactsSource,
        fingerprint: nextFingerprint,
        moduleGraph: compiled.moduleGraph,
        moduleMap: loadedModuleMap,
      };
    });
  const graph = await resolveRuntimeAgentGraph({
    manifest: compileResult.manifest,
    moduleMap,
  });

  registerGraphWorkflowTools(graph, moduleMap);

  let cachedModelMetadata: Promise<ModelMetadata> | undefined;
  const loadMetadata = (): Promise<ModelMetadata> => {
    cachedModelMetadata ??= loadModelMetadata(compiledArtifactsSource).catch((error: unknown) => {
      cachedModelMetadata = undefined;
      throw error;
    });
    return cachedModelMetadata;
  };

  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({
      channels: collectResolvedChannels(graph),
    }),
    compiledArtifactsSource,
    graph,
    modelMetadata: loadMetadata,
    moduleMap,
    resolvedAgent: graph.root.agent,
    subagentRegistry: graph.root.subagentRegistry,
    toolRegistry: graph.root.toolRegistry,
    turnAgent: graph.root.turnAgent,
  };

  const baseAgent = fromCompiledBundle(bundle);
  let prewarmPromise: Promise<void> | undefined;
  const ensurePrewarmed = (): Promise<void> => {
    if (prewarmPromise === undefined) {
      prewarmPromise = import("#execution/sandbox/prewarm.js")
        .then(({ prewarmAppSandboxes }) =>
          prewarmAppSandboxes({
            appRoot,
            compiledArtifactsSource,
            loadAgentGraph: async () => graph,
            moduleGraph,
          }),
        )
        .catch((error: unknown) => {
          prewarmPromise = undefined;
          throw error;
        });
    }
    return prewarmPromise;
  };

  const wrapRoster = (ownerAgent: SessionAgent): SessionAgent["roster"] => {
    return (dynamicSelections) => {
      const baseRoster = ownerAgent.roster(dynamicSelections);
      return {
        ...baseRoster,
        childRuntime(target, runtimeOverrides) {
          if (target.source.type === "runtime" && runtimeOverrides?.model === undefined) {
            return { agent: ownerAgent === baseAgent ? wrappedAgent : ownerAgent };
          }
          const nodeId = target.action.nodeId;
          const node =
            nodeId === ROOT_COMPILED_AGENT_NODE_ID ? graph.root : graph.nodesByNodeId.get(nodeId);
          if (node !== undefined) {
            const subBundle: CompiledRuntimeAgentBundle = {
              ...bundle,
              graph: { ...bundle.graph, root: node },
              nodeId: nodeId === ROOT_COMPILED_AGENT_NODE_ID ? undefined : nodeId,
              resolvedAgent: node.agent,
              subagentRegistry: node.subagentRegistry,
              toolRegistry: node.toolRegistry,
              turnAgent:
                runtimeOverrides?.model !== undefined
                  ? {
                      id: node.turnAgent.id,
                      ...(node.turnAgent.nodeId !== undefined && { nodeId: node.turnAgent.nodeId }),
                      ...(node.turnAgent.compactionModel !== undefined && {
                        compactionModel: node.turnAgent.compactionModel,
                      }),
                      ...(node.turnAgent.reasoning !== undefined && {
                        reasoning: node.turnAgent.reasoning,
                      }),
                      model: runtimeOverrides.model,
                      tools: node.turnAgent.tools,
                      workspaceSpec: node.turnAgent.workspaceSpec,
                    }
                  : node.turnAgent,
            };
            const subAgent = fromCompiledBundle(subBundle);
            const wrappedSubAgent: SessionAgent = {
              ...subAgent,
              reference: { id: `${baseAgent.id}:${nodeId}:${randomUUID()}`, kind: "runtime" },
              roster: wrapRoster(subAgent),
              async sandbox() {
                await ensurePrewarmed();
                return {
                  registry: node.sandboxRegistry,
                  template: { compiledArtifactsSource },
                };
              },
            };
            return {
              agent: wrappedSubAgent,
              ...(runtimeOverrides !== undefined && {
                agentSessionRuntimeOverrides: runtimeOverrides,
              }),
              ...(target.dynamicSubagentAgentConfig !== undefined && {
                dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
              }),
            };
          }
          return baseRoster.childRuntime(target, runtimeOverrides);
        },
      };
    };
  };

  const wrappedAgent: SessionAgent = {
    ...baseAgent,
    reference: { id: baseAgent.id, kind: "runtime" },
    roster: wrapRoster(baseAgent),
    async sandbox() {
      await ensurePrewarmed();
      return await baseAgent.sandbox();
    },
  };

  loadedModuleState.set(wrappedAgent, {
    fingerprint,
    moduleMap,
  });
  return wrappedAgent;
}

function collectResolvedChannels(graph: ResolvedAgentGraphBundle) {
  const seen = new Set<string>();
  const channels = [];
  for (const node of [graph.root, ...graph.nodesByNodeId.values()]) {
    for (const channel of node.agent.channels) {
      if (seen.has(channel.name)) continue;
      seen.add(channel.name);
      channels.push(channel);
    }
  }
  return channels;
}

function registerGraphWorkflowTools(
  graph: ResolvedAgentGraphBundle,
  moduleMap: CompiledModuleMap,
): void {
  const entries: readonly {
    readonly nodeId: string;
    readonly node: ResolvedAgentGraphBundle["root"];
  }[] = [
    { node: graph.root, nodeId: ROOT_COMPILED_AGENT_NODE_ID },
    ...[...graph.nodesByNodeId.entries()].map(([nodeId, node]) => ({ node, nodeId })),
  ];
  for (const { node, nodeId } of entries) {
    const scope = moduleMap.nodes[nodeId];
    const modules = scope?.modules ?? {};
    for (const entry of node.toolRegistry.toolsByName.values()) {
      const handling = entry.prepared.behavior?.handling;
      if (handling?.kind !== "dispatch" || handling.target.kind !== "workflow-tool-call") {
        continue;
      }
      const { entryPoint, workflowId } = handling.target;
      const mod = modules[entry.prepared.sourceId];
      const definition = mod?.default ?? entry.definition;
      if (!isWorkflowToolDefinition(definition)) continue;
      const fn = Reflect.get(definition, entryPoint);
      if (typeof fn === "function") {
        registerCodeWorkflow(workflowId, fn as WorkflowFunction);
      }
    }
    for (const resolver of node.agent.definitions) {
      if (resolver.kind !== "tool") continue;
      const candidate = resolver.evaluate;
      if (isWorkflowToolDefinition(candidate)) {
        const [entryPoint] = readWorkflowToolEntryPoints(candidate);
        const fn = entryPoint === undefined ? undefined : Reflect.get(candidate, entryPoint);
        if (typeof fn === "function") {
          const workflowId = Reflect.get(fn, "workflowId");
          if (typeof workflowId === "string") {
            registerCodeWorkflow(workflowId, fn as WorkflowFunction);
          }
        }
      }
    }
  }
}
