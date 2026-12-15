import { agentContentsOf } from "#compiler/stack/compiled-agent.js";
import { approvalsLayer, parentModelLayerFor } from "#compiler/stack/compiled-stack.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import type { KernelConfig } from "#harness/types.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import { createAgentNodeBundle, type AgentGraph, type AgentNodeBundle } from "#runtime/graph.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { RuntimeStepLifecycle } from "./inline-agent-layers.js";

export interface ToCompiledCoreAgentOptions {
  readonly nodeId?: string;
  readonly resolveModel?: KernelConfig["resolveModel"];
}

function resolveCompiledSessionUsage(
  bundle: Pick<AgentNodeBundle, "graph" | "resolvedAgent">,
): SessionUsageLimit | false | undefined {
  return (
    bundle.resolvedAgent.config?.limits?.sessionUsage ??
    bundle.graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.limits?.sessionUsage
  );
}

function compiledConnectionsOf(bundle: AgentNodeBundle) {
  const node = (bundle.node ?? bundle.graph.root).agent;
  if (node === undefined) return undefined;
  const hasDynamic = node.definitions.some(({ kind }) => kind === "connection");
  return node.connections.length === 0 && !hasDynamic ? undefined : node.connections;
}

function compiledStaticToolsOf(bundle: AgentNodeBundle) {
  const node = bundle.node ?? bundle.graph.root;
  const subagentToolNames = new Set(bundle.subagentRegistry.preparedTools.map((tool) => tool.name));
  return new Map(
    [...createNodeHarnessTools({ node })].filter(([name, definition]) => {
      if (subagentToolNames.has(name)) return false;
      const handling = definition.behavior?.handling;
      return !(handling?.kind === "dispatch" && handling.target.kind === "self-agent-call");
    }),
  );
}

async function lowerCompiledNode(
  graph: AgentGraph,
  lifecycle: RuntimeStepLifecycle | undefined,
  options: ToCompiledCoreAgentOptions,
  description?: string,
): Promise<CoreAgentInput | CoreSubagentDefinition> {
  const bundle = createAgentNodeBundle(graph, options.nodeId);
  const agent = bundle.resolvedAgent;
  const label = agent.config?.name ?? bundle.turnAgent.id;

  if (agent.config?.tool === "deferred") {
    throw new Error(
      `Compiled agent "${label}" uses tool: "deferred", which is not supported by createRuntime().`,
    );
  }
  if (bundle.subagentRegistry.dynamicResolvers.length > 0) {
    const names = bundle.subagentRegistry.dynamicResolvers
      .map((resolver) => `"${resolver.name}"`)
      .join(", ");
    throw new Error(
      `Compiled agent "${label}" uses dynamic subagents (${names}), which are not supported by createRuntime().`,
    );
  }

  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
  if (agent.config?.tool !== false) {
    const visibleSubagentNames = new Set(
      bundle.subagentRegistry.preparedTools.map((tool) => tool.name),
    );
    for (const [subName, registered] of bundle.subagentRegistry.subagentsByName.entries()) {
      const def = registered.definition;
      if (def.tool === false || !visibleSubagentNames.has(subName)) continue;
      if (def.kind === "remote") {
        throw new Error(
          `Compiled agent "${label}" uses remote subagent "${subName}", which is not supported by createRuntime().`,
        );
      }
      if (def.tool === "deferred") {
        throw new Error(
          `Compiled subagent "${subName}" uses tool: "deferred", which is not supported by createRuntime().`,
        );
      }
      const lowered = (await lowerCompiledNode(
        graph,
        lifecycle,
        { ...options, nodeId: def.nodeId },
        def.description,
      )) as CoreSubagentDefinition;
      subagentEntries.push([subName, lowered]);
    }
  }

  const contents = await agentContentsOf(bundle);
  const staticTools = compiledStaticToolsOf(bundle);
  const compactionStrategy = agent.config?.experimental?.compaction;
  const harness =
    compactionStrategy === undefined
      ? undefined
      : defineHarness({ compact: adaptCompactionStrategy(compactionStrategy) });

  const postLayers: HarnessLayer[] = [
    approvalsLayer,
    ...(contents.layers?.workspace !== undefined ? [contents.layers.workspace] : []),
    ...(contents.layers?.skills !== undefined ? [contents.layers.skills] : []),
    ...[...contents.skills].reverse(),
    connectionsLayer,
    ...[...contents.files.scheduleTools].reverse(),
    ...[...contents.tools].reverse(),
    ...[...contents.files.memory].reverse(),
    ...(staticTools.size > 0
      ? [{ ...staticToolsLayerFor(staticTools), id: "eve.compiled-tools" }]
      : []),
    ...[...contents.connections].reverse(),
    ...[...contents.instructions].reverse(),
    ...(contents.layers?.instructions !== undefined ? [contents.layers.instructions] : []),
    ...[...contents.model].reverse(),
    ...[...contents.files.hooks].reverse(),
  ];

  const resolvedNodeId = bundle.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const sessionTimeoutMs = agent.config?.limits?.sessionTimeoutMs;
  const sessionUsage = resolveCompiledSessionUsage(bundle);
  const hasLimits = sessionTimeoutMs !== undefined || sessionUsage !== undefined;
  const compactionModel = bundle.turnAgent.compactionModel;
  const compactionThreshold = agent.config?.compaction?.thresholdPercent;
  const hasCompaction = compactionModel !== undefined || compactionThreshold !== undefined;

  const hasConnections = compiledConnectionsOf(bundle) !== undefined;
  const stepLifecycle =
    lifecycle === undefined
      ? undefined
      : lifecycle.bindNode({
          agentId: bundle.turnAgent.id,
          ...(agent.config?.name !== undefined && { agentName: agent.config.name }),
          catalogScopeId: `${bundle.turnAgent.id}:${graph.id}`,
          ...(hasConnections && { connections: () => compiledConnectionsOf(bundle) }),
          ...(bundle.turnAgent.model?.id !== undefined && {
            defaultModelId: bundle.turnAgent.model.id,
          }),
          nodeId: resolvedNodeId,
          sandbox: async () => {
            await graph.prepareSandboxes?.();
            return {
              registry: (bundle.node ?? bundle.graph.root).sandboxRegistry,
              template: {
                appRoot: graph.appRoot,
                compiledArtifactsSource: bundle.compiledArtifactsSource,
                ...(graph.sandboxPreparedArtifacts !== undefined && {
                  preparedArtifacts: graph.sandboxPreparedArtifacts,
                }),
              },
            };
          },
        });

  const baseResolveModel: KernelConfig["resolveModel"] =
    options.resolveModel ??
    ((reference) =>
      resolveRuntimeModelReference(reference, { graph: bundle.graph, nodeId: bundle.nodeId }));

  const coreInput: CoreAgentInput = {
    ...(contents.layers?.catalog !== undefined && { catalogLayer: contents.layers.catalog }),
    ...(hasCompaction && {
      compaction: {
        ...(compactionModel !== undefined && { model: compactionModel }),
        ...(compactionThreshold !== undefined && { threshold: compactionThreshold }),
      },
    }),
    ...(agent.config?.defaultTools !== undefined && { defaultTools: agent.config.defaultTools }),
    ...(agent.config?.experimental?.eagerToolExecution === true && { eagerToolExecution: true }),
    id: bundle.turnAgent.id,
    ...(hasLimits && {
      limits: {
        ...(sessionTimeoutMs !== undefined && { sessionTimeoutMs }),
        ...(sessionUsage !== undefined && { sessionUsage }),
      },
    }),
    ...(harness !== undefined && { harness }),
    ...(agent.config?.name !== undefined && { name: agent.config.name }),
    nodeId: resolvedNodeId,
    ...(postLayers.length > 0 && { postLayers }),
    preLayers: [contents.layers?.parentModel ?? parentModelLayerFor(bundle)],
    ...(bundle.turnAgent.reasoning !== undefined && { reasoning: bundle.turnAgent.reasoning }),
    resolveModel: baseResolveModel,
    ...(subagentEntries.length > 0 && { subagents: Object.fromEntries(subagentEntries) }),
  };

  const result =
    description === undefined
      ? coreInput
      : ({ ...coreInput, description } as CoreSubagentDefinition);
  return bindCoreAgentStepLifecycle(result, stepLifecycle);
}

export async function toCompiledCoreAgentInput(
  graph: AgentGraph,
  lifecycle?: RuntimeStepLifecycle,
  options: ToCompiledCoreAgentOptions = {},
): Promise<CoreAgentInput> {
  return await lowerCompiledNode(graph, lifecycle, options);
}
