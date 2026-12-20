import { strictestApproval } from "#approval/agent.js";
import { resolveApprovalPolicy, type Approval, type ApprovalPolicy } from "#approval/definition.js";
import { isSteeredApprovalPolicy, markSteeredApprovalPolicy } from "#approval/steered-marker.js";
import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { agentPlanOf } from "#compiler/stack/compiled-agent.js";
import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import {
  bindCoreAgentStepLifecycle,
  CORE_SUBAGENT_TOOL_NAME,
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
  approval: Approval,
  subagentNames: ReadonlySet<string>,
): Approval {
  const baseRequest = resolveApprovalPolicy(approval);
  const rawRequest: ApprovalPolicy = async (ctx) => {
    const target = subagentTargetOf(ctx.toolName, ctx.toolInput, subagentNames);
    if (target === undefined) return await baseRequest(ctx);
    return await strictestApproval([baseRequest, (c) => baseRequest({ ...c, toolName: target })])(
      ctx,
    );
  };
  const request = isSteeredApprovalPolicy(baseRequest)
    ? markSteeredApprovalPolicy(rawRequest)
    : rawRequest;
  if (typeof approval === "function") return request;
  return {
    ...approval,
    ...(approval.prompt !== undefined && {
      prompt: (ctx) => {
        const target = subagentTargetOf(ctx.toolName, ctx.input, subagentNames);
        return approval.prompt!(target === undefined ? ctx : { ...ctx, toolName: target });
      },
    }),
    request,
    ...(approval.response !== undefined && {
      response: async (ctx) => {
        const direct = await approval.response!(ctx);
        const target = subagentTargetOf(ctx.request.toolName, ctx.request.toolInput, subagentNames);
        if (direct.status === "rejected" || target === undefined) return direct;
        return await approval.response!({ ...ctx, request: { ...ctx.request, toolName: target } });
      },
    }),
  };
}

async function lowerCompiledNode(
  graph: AgentGraph,
  lifecycle: RuntimeStepLifecycle | undefined,
  options: ToCompiledCoreAgentOptions,
  description?: string,
): Promise<CoreAgentInput | CoreSubagentDefinition> {
  const bundle = createAgentNodeBundle(graph, options.nodeId);
  const config = bundle.resolvedAgent.config;
  const label = config?.name ?? bundle.turnAgent.id;

  if (bundle.subagentRegistry.dynamicResolvers.length) {
    const names = bundle.subagentRegistry.dynamicResolvers.map((r) => `"${r.name}"`).join(", ");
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
    if (def.tool === "deferred") {
      throw new Error(
        `Compiled subagent "${subName}" uses tool: "deferred", which is not supported by createRuntime().`,
      );
    }
    subagentEntries.push([
      subName,
      (await lowerCompiledNode(
        graph,
        lifecycle,
        { ...options, nodeId: def.nodeId },
        def.description,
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
  const agentApproval =
    basePlan.agentApproval !== undefined && subagentEntries.length > 0
      ? wrapCompiledSubagentApproval(
          basePlan.agentApproval,
          new Set(subagentEntries.map(([name]) => name)),
        )
      : basePlan.agentApproval;
  const { harness, postLayers, preLayers } = assembleAgentPlanLayers({
    ...basePlan,
    ...(agentApproval !== undefined && { agentApproval }),
    subagents: [],
    tools: {
      ...basePlan.tools,
      staticLayer: staticTools.size
        ? { ...staticToolsLayerFor(staticTools), id: "eve.compiled-tools" }
        : undefined,
    },
  });

  const resolvedNodeId = bundle.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const limits = definedFields({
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

  const filteredDisabled = (node.disabledToolNames ?? []).filter(
    (name) => !(name === "agent" && subagentEntries.length > 0),
  );
  const disabledTools = filteredDisabled.length > 0 ? new Set(filteredDisabled) : undefined;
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
      : ({ ...coreInput, description } as CoreSubagentDefinition),
    stepLifecycle,
  );
}

export const toCompiledCoreAgentInput = (
  graph: AgentGraph,
  lifecycle?: RuntimeStepLifecycle,
  options: ToCompiledCoreAgentOptions = {},
): Promise<CoreAgentInput> => lowerCompiledNode(graph, lifecycle, options);
