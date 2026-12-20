import { strictestApproval } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import { isSteeredApprovalPolicy, markSteeredApprovalPolicy } from "#approval/steered-marker.js";
import { builtinsLayerFor } from "#compiler/stack/builtins.js";
import { agentContentsOf } from "#compiler/stack/compiled-agent.js";
import { parentModelLayerFor } from "#compiler/stack/compiled-stack.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import {
  bindCoreAgentStepLifecycle,
  CORE_SUBAGENT_TOOL_NAME,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { sandboxAttachmentsLayer } from "#execution/attachments/harness.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import type { KernelConfig } from "#harness/types.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import { createAgentNodeBundle, type AgentGraph, type AgentNodeBundle } from "#runtime/graph.js";
import type { SessionUsageLimitSetting } from "#shared/agent-definition.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { RuntimeStepLifecycle } from "./inline-agent-layers.js";

export interface ToCompiledCoreAgentOptions {
  readonly nodeId?: string;
  readonly resolveModel?: KernelConfig["resolveModel"];
}

function resolveCompiledSessionUsage(
  bundle: Pick<AgentNodeBundle, "graph" | "resolvedAgent">,
): SessionUsageLimitSetting | false | undefined {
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

function subagentTargetOf(
  toolName: string,
  input: unknown,
  subagentNames: ReadonlySet<string>,
): string | undefined {
  if (toolName !== CORE_SUBAGENT_TOOL_NAME || typeof input !== "object" || input === null) {
    return undefined;
  }
  const target = (input as { readonly target?: unknown }).target;
  return typeof target === "string" && subagentNames.has(target) ? target : undefined;
}

function wrapCompiledSubagentApproval(
  approval: ApprovalPolicy,
  subagentNames: ReadonlySet<string>,
): ApprovalPolicy {
  const rawRequest: ApprovalPolicy = async (ctx) => {
    const target = subagentTargetOf(ctx.toolName, ctx.toolInput, subagentNames);
    if (target === undefined) return await approval(ctx);
    return await strictestApproval([approval, (c) => approval({ ...c, toolName: target })])(ctx);
  };
  return isSteeredApprovalPolicy(approval) ? markSteeredApprovalPolicy(rawRequest) : rawRequest;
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

  const visibleSubagentNames = new Set(
    bundle.subagentRegistry.preparedTools.map((tool) => tool.name),
  );
  const activeDynamicResolvers = bundle.subagentRegistry.dynamicResolvers.filter(
    (resolver) => resolver.tool !== false && visibleSubagentNames.has(resolver.name),
  );
  if (activeDynamicResolvers.length > 0) {
    const names = activeDynamicResolvers.map((resolver) => `"${resolver.name}"`).join(", ");
    throw new Error(
      `Compiled agent "${label}" uses dynamic subagents (${names}), which are not supported by createRuntime().`,
    );
  }

  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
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

  const contents = await agentContentsOf(bundle);
  const subagentApproval =
    contents.agentApproval !== undefined && subagentEntries.length > 0
      ? wrapCompiledSubagentApproval(
          contents.agentApproval,
          new Set(subagentEntries.map(([name]) => name)),
        )
      : undefined;
  const staticTools = compiledStaticToolsOf(bundle);
  const compactionStrategy = agent.config?.experimental?.compaction;
  const harness =
    compactionStrategy === undefined
      ? undefined
      : defineHarness({ compact: adaptCompactionStrategy(compactionStrategy) });

  const postLayers: HarnessLayer[] = [
    ...(subagentApproval !== undefined
      ? [
          {
            id: "eve.compiled-subagent-approval",
            label: "compiled subagent approval",
            resolveTools: async (_run, below) => ({
              ...(await below()),
              agentApproval: subagentApproval,
            }),
          } satisfies HarnessLayer,
        ]
      : []),
    contents.layers?.builtins ?? builtinsLayerFor(),
    ...(contents.harness?.naked === true ? [] : [sandboxAttachmentsLayer]),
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
          sandbox: async () => ({
            registry: (bundle.node ?? bundle.graph.root).sandboxRegistry,
            template: {
              appRoot: graph.appRoot,
              compiledArtifactsSource: bundle.compiledArtifactsSource,
              ...(graph.prepareSandboxes !== undefined && {
                prepareSandboxes: graph.prepareSandboxes,
              }),
              ...(graph.sandboxPreparedArtifacts !== undefined && {
                preparedArtifacts: graph.sandboxPreparedArtifacts,
              }),
            },
          }),
        });

  const baseResolveModel: KernelConfig["resolveModel"] =
    options.resolveModel ??
    ((reference) =>
      resolveRuntimeModelReference(reference, { graph: bundle.graph, nodeId: bundle.nodeId }));

  const node = bundle.node ?? bundle.graph.root;
  const filteredDisabled = (node.disabledToolNames ?? []).filter(
    (name) => !(name === "agent" && subagentEntries.length > 0),
  );
  const disabledTools = filteredDisabled.length > 0 ? new Set(filteredDisabled) : undefined;
  const preLayers: HarnessLayer[] = [
    contents.layers?.parentModel ?? parentModelLayerFor(bundle),
    ...(contents.layers?.discovery ?? []),
    ...(contents.layers?.catalogFloor !== undefined ? [contents.layers.catalogFloor] : []),
    ...(disabledTools !== undefined
      ? [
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
      : []),
  ];

  const coreInput: CoreAgentInput = {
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
    preLayers,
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
