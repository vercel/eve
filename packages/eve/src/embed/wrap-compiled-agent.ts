import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import {
  registerCodeWorkflow,
  type CodeWorkflowFunction as WorkflowFunction,
} from "#execution/in-process/code-workflows.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { RuntimeMemoryCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

export interface WrapInProcessCompiledAgentInput {
  readonly appRoot: string;
  readonly compiledArtifactsSource: RuntimeMemoryCompiledArtifactsSource;
  readonly moduleGraph?: AuthoredModuleGraph;
  readonly runtimeReferenceId?: string;
}

export async function wrapInProcessCompiledAgent(
  input: WrapInProcessCompiledAgentInput,
): Promise<SessionAgent> {
  const { appRoot, compiledArtifactsSource, moduleGraph } = input;
  const bundle = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
  const { graph, moduleMap } = bundle;

  registerGraphWorkflowTools(graph, moduleMap);

  let prewarmPromise: Promise<void> | undefined;
  compiledArtifactsSource.prepareSandboxes = (): Promise<void> => {
    if (prewarmPromise === undefined) {
      prewarmPromise = import("#execution/sandbox/prewarm.js")
        .then(({ prewarmAppSandboxes }) =>
          prewarmAppSandboxes({
            appRoot,
            compiledArtifactsSource,
            loadAgentGraph: async () => graph,
            ...(moduleGraph !== undefined && { moduleGraph }),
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
    }
    return prewarmPromise;
  };

  const agent = fromCompiledBundle(bundle);
  if (input.runtimeReferenceId === undefined) return agent;
  return {
    ...agent,
    reference: { id: input.runtimeReferenceId, kind: "runtime" },
  };
}

function registerGraphWorkflowTools(
  graph: ResolvedAgentGraphBundle,
  moduleMap: CompiledModuleMap,
): void {
  const entries = [
    { node: graph.root, nodeId: ROOT_COMPILED_AGENT_NODE_ID },
    ...[...graph.nodesByNodeId.entries()].map(([nodeId, node]) => ({ node, nodeId })),
  ];
  for (const { node, nodeId } of entries) {
    const modules = moduleMap.nodes[nodeId]?.modules ?? {};
    for (const entry of node.toolRegistry.toolsByName.values()) {
      const handling = entry.prepared.behavior?.handling;
      if (handling?.kind !== "dispatch" || handling.target.kind !== "workflow-tool-call") {
        continue;
      }
      const { entryPoint, workflowId } = handling.target;
      const definition = modules[entry.prepared.sourceId]?.default ?? entry.definition;
      if (!isWorkflowToolDefinition(definition)) continue;
      const fn = Reflect.get(definition, entryPoint);
      if (typeof fn === "function") {
        registerCodeWorkflow(workflowId, fn as WorkflowFunction);
      }
    }
  }
}
