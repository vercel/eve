import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { agentPlanOf } from "#compiler/stack/compiled-agent.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import type { KernelConfig } from "#harness/types.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import { createAgentNodeBundle, type AgentGraph } from "#runtime/graph.js";
import { definedFields } from "#shared/objects.js";

import type { RuntimeStepLifecycle } from "./step-lifecycle.js";

export interface ToCompiledCoreAgentOptions {
  readonly nodeId?: string;
  readonly resolveModel?: KernelConfig["resolveModel"];
}

async function lowerCompiledNode(
  graph: AgentGraph,
  lifecycle: RuntimeStepLifecycle | undefined,
  options: ToCompiledCoreAgentOptions,
  description?: string,
  deferred?: boolean,
): Promise<CoreAgentInput | CoreSubagentDefinition> {
  const bundle = createAgentNodeBundle(graph, options.nodeId);
  const config = bundle.resolvedAgent.config;
  const label = config?.name ?? bundle.turnAgent.id;

  const enabledDynamic = bundle.subagentRegistry.dynamicResolvers.filter((r) => r.tool !== false);
  if (enabledDynamic.length) {
    const names = enabledDynamic.map((r) => `"${r.name}"`).join(", ");
    throw new Error(
      `Compiled agent "${label}" uses dynamic subagents (${names}), which is not supported by createRuntime().`,
    );
  }

  const subagentToolNames = new Set(bundle.subagentRegistry.preparedTools.map((t) => t.name));
  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
  for (const [subName, { definition: def }] of bundle.subagentRegistry.subagentsByName) {
    if (def.tool === false || !subagentToolNames.has(subName)) continue;
    if (def.kind === "remote") {
      throw new Error(
        `Compiled agent "${label}" uses remote subagent "${subName}", which is not supported by createRuntime().`,
      );
    }
    subagentEntries.push([
      subName,
      (await lowerCompiledNode(
        graph,
        lifecycle,
        { ...options, nodeId: def.nodeId },
        def.description,
        def.tool === "deferred",
      )) as CoreSubagentDefinition,
    ]);
  }

  const node = bundle.node ?? bundle.graph.root;
  const staticTools = new Map(
    [...createNodeHarnessTools({ node })].filter(([name, def]) => {
      if (subagentToolNames.has(name)) return false;
      const h = def.behavior?.handling;
      return !(h?.kind === "dispatch" && h.target.kind === "self-agent-call");
    }),
  );
  const basePlan = await agentPlanOf(bundle);
  const { harness, postLayers, preLayers } = assembleAgentPlanLayers(
    {
      ...basePlan,
      subagents: [],
      tools: {
        ...basePlan.tools,
        staticLayer: staticTools.size
          ? { ...staticToolsLayerFor(staticTools), id: "eve.compiled-tools" }
          : undefined,
      },
    },
    subagentEntries.length > 0 ? { skipTaskTools: true } : undefined,
  );

  const resolvedNodeId = bundle.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const limits = definedFields({
    interactionTimeoutMs: config?.limits?.interactionTimeoutMs,
    sessionTimeoutMs: config?.limits?.sessionTimeoutMs,
    sessionUsage:
      config?.limits?.sessionUsage ??
      graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.limits?.sessionUsage,
  });
  const compaction = definedFields({
    model: bundle.turnAgent.compactionModel,
    threshold: config?.compaction?.thresholdPercent,
  });
  const nodeAgent = node.agent;
  const connections =
    nodeAgent &&
    (nodeAgent.connections.length > 0 || nodeAgent.definitions.some((d) => d.kind === "connection"))
      ? nodeAgent.connections
      : undefined;

  const stepLifecycle = lifecycle?.bindNode(
    definedFields({
      agentId: bundle.turnAgent.id,
      agentName: config?.name,
      catalogScopeId: `${bundle.turnAgent.id}:${graph.id}`,
      connections: connections ? () => connections : undefined,
      defaultModelId: bundle.turnAgent.model?.id,
      nodeId: resolvedNodeId,
      sandbox: async () => ({
        registry: node.sandboxRegistry,
        template: definedFields({
          appRoot: graph.appRoot,
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          prepareSandboxes: graph.prepareSandboxes,
          preparedArtifacts: graph.sandboxPreparedArtifacts,
        }),
      }),
    }),
  );

  const disabledTools =
    node.disabledToolNames !== undefined && node.disabledToolNames.length > 0
      ? new Set(node.disabledToolNames)
      : undefined;
  const effectivePreLayers: HarnessLayer[] =
    disabledTools !== undefined
      ? [
          ...preLayers,
          {
            id: "eve.compiled-disabled-tools",
            label: "compiled disabled tools",
            resolveTools: async (_run, below) => {
              const lower = await below();
              const entries = new Map(
                [...lower.entries].filter(([name]) => !disabledTools.has(name)),
              );
              return entries.size === lower.entries.size
                ? lower
                : { ...lower, catalog: undefined, entries };
            },
          } satisfies HarnessLayer,
        ]
      : [...preLayers];

  const coreInput = definedFields<CoreAgentInput>({
    compaction: Object.keys(compaction).length ? compaction : undefined,
    defaultTools: config?.defaultTools,
    eagerToolExecution: config?.experimental?.eagerToolExecution === true ? true : undefined,
    harness,
    id: bundle.turnAgent.id,
    limits: Object.keys(limits).length ? limits : undefined,
    name: config?.name,
    nodeId: resolvedNodeId,
    postLayers: postLayers.length ? postLayers : undefined,
    preLayers: effectivePreLayers.length ? effectivePreLayers : undefined,
    reasoning: bundle.turnAgent.reasoning,
    resolveModel:
      options.resolveModel ??
      ((ref) => resolveRuntimeModelReference(ref, { graph: bundle.graph, nodeId: bundle.nodeId })),
    subagents: subagentEntries.length ? Object.fromEntries(subagentEntries) : undefined,
  });

  return bindCoreAgentStepLifecycle(
    description === undefined
      ? coreInput
      : ({
          ...coreInput,
          ...(deferred === true && { deferred: true }),
          description,
        } as CoreSubagentDefinition),
    stepLifecycle,
  );
}

export const toCompiledCoreAgentInput = (
  graph: AgentGraph,
  lifecycle?: RuntimeStepLifecycle,
  options: ToCompiledCoreAgentOptions = {},
): Promise<CoreAgentInput> => lowerCompiledNode(graph, lifecycle, options);
