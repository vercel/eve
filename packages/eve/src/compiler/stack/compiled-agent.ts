import "#runtime/register-eve-host.js";
import { resolveAgentApproval } from "#runtime/agent/resolve-approval.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { compiledDelegates } from "#execution/agent-sessions/metadata.js";
import { compiledAgentRoster } from "#execution/agent-sessions/roster.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { SessionUsageLimitSetting } from "#shared/agent-definition.js";
import {
  registerCodeWorkflow,
  type CodeWorkflowFunction as WorkflowFunction,
} from "#hosts/local/code-workflows.js";
import { memoryLayer, memoryToolsLayer } from "#memory/definition.js";
export { memoryLayer, memoryToolsLayer };
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#runtime/cache-key.js";
import { createAgentNodeBundle, type AgentGraph, type AgentNodeBundle } from "#runtime/graph.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { type SessionAgent, type SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import { declared, type ResolvedScheduleCollection } from "#runtime/types.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import {
  buildAgentStack,
  compactionModelLayer,
  loadDynamicModelLayer,
  parentModelLayerFor,
  resolveEveDynamicModel,
  settingsOf,
  staticModelLayer,
  type AgentLayers,
} from "./compiled-stack.js";
import { catalogLayerFor, standaloneCatalogLayerFor } from "./catalog.js";
import { connectionLayerFor } from "./connections.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { defineHarness } from "#shared/harness-definition.js";
import { stackOf, type HarnessLayer } from "#definitions/harness/stack.js";
import { hookLayer } from "./hooks.js";
import {
  dynamicInstructionsLayer,
  instructionsLayerFor,
  workspaceLayerFor,
} from "./instructions.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import {
  createSkillFileSync,
  modelSkillRootForProvider,
  owningSandboxProviderFromBundle,
  skillLayer,
  skillsLayerFor,
} from "./skills.js";
import { subagentLayerFor } from "./subagents.js";
import {
  dynamicToolNodeInfoOf,
  toolLayerFor,
  toolsLayer,
  type DynamicToolNodeInfo,
} from "./tools.js";

const agents = new WeakMap<CompiledBundle, SessionAgent>();
const graphAgents = new WeakMap<AgentGraph, Map<string, SessionAgent>>();
const registeredWorkflowGraphs = new WeakSet<AgentGraph>();

function registerGraphWorkflowTools(graph: AgentGraph): void {
  if (registeredWorkflowGraphs.has(graph)) return;
  registeredWorkflowGraphs.add(graph);
  const entries = [
    { node: graph.root, nodeId: ROOT_COMPILED_AGENT_NODE_ID },
    ...[...graph.nodesByNodeId.entries()].map(([nodeId, node]) => ({ node, nodeId })),
  ];
  for (const { node } of entries) {
    for (const entry of node.toolRegistry.toolsByName.values()) {
      const handling = entry.prepared.behavior?.handling;
      if (handling?.kind !== "dispatch" || handling.target.kind !== "workflow-tool-call") {
        continue;
      }
      const { entryPoint, workflowId } = handling.target;
      const definition = entry.definition.workflowDefinition ?? entry.definition;
      if (!isWorkflowToolDefinition(definition)) continue;
      const fn = Reflect.get(definition, entryPoint);
      if (typeof fn === "function") {
        registerCodeWorkflow(workflowId, fn as WorkflowFunction);
      }
    }
  }
}

export interface FromAgentGraphOptions {
  readonly nodeId?: string;
  readonly runtimeReferenceId?: string;
}

export function fromAgentGraph(
  graph: AgentGraph,
  options: FromAgentGraphOptions = {},
): SessionAgent {
  if (graph.compiledArtifactsSource.kind === "memory") {
    registerGraphWorkflowTools(graph);
  }
  const cacheKey = `${options.nodeId ?? ""}\0${options.runtimeReferenceId ?? ""}`;
  let byKey = graphAgents.get(graph);
  if (byKey === undefined) {
    byKey = new Map();
    graphAgents.set(graph, byKey);
  }
  const known = byKey.get(cacheKey);
  if (known !== undefined) return known;

  const bundle = createAgentNodeBundle(graph, options.nodeId);
  const agent = createSessionAgentFromBundle(bundle, graph, options.runtimeReferenceId);
  byKey.set(cacheKey, agent);
  return agent;
}

export function fromCompiledBundle(bundle: CompiledBundle): SessionAgent {
  const known = agents.get(bundle);
  if (known !== undefined) return known;
  const agent = createSessionAgentFromBundle(bundle, bundle.agentGraph, undefined);
  agents.set(bundle, agent);
  return agent;
}

function createSessionAgentFromBundle(
  bundle: AgentNodeBundle,
  graph: AgentGraph | undefined,
  runtimeReferenceId: string | undefined,
): SessionAgent {
  const isMemory = bundle.compiledArtifactsSource?.kind === "memory";
  return createSessionAgent({
    adapters: bundle.adapterRegistry,
    compiled: bundle,
    connections: () => {
      const node = (bundle.node ?? bundle.graph.root).agent;
      if (node === undefined) return undefined;
      const hasDynamic = node.definitions.some(({ kind }) => kind === "connection");
      return node.connections.length === 0 && !hasDynamic ? undefined : node.connections;
    },
    delegates: (ctx) => compiledDelegates(bundle, ctx),
    harness: async () => buildAgentStack(await agentContentsOf(bundle)),
    id: () => bundle.turnAgent?.id ?? "",
    name: () => bundle.resolvedAgent?.config?.name,
    nodeId: () => bundle.nodeId,
    reference: () => {
      if (runtimeReferenceId !== undefined) {
        return { id: runtimeReferenceId, kind: "runtime" };
      }
      if (isMemory) {
        const graphId = graph?.id ?? bundle.compiledArtifactsSource.id;
        return { id: `graph:${graphId}:${bundle.nodeId ?? "__root__"}`, kind: "runtime" };
      }
      return {
        kind: "bundle",
        nodeId: bundle.nodeId,
        source: bundle.compiledArtifactsSource,
      };
    },
    revision: async () => {
      const deploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
      if (deploymentId) return `deployment:${deploymentId}`;
      return await resolveRuntimeCompiledArtifactsVersionedCacheKey(bundle.compiledArtifactsSource);
    },
    roster: (dynamicSelections) => compiledAgentRoster(bundle, dynamicSelections),
    sandbox: async () => ({
      registry: (bundle.node ?? bundle.graph.root).sandboxRegistry,
      template: {
        ...(graph !== undefined && { appRoot: graph.appRoot }),
        compiledArtifactsSource: bundle.compiledArtifactsSource,
        ...(graph?.prepareSandboxes !== undefined && { prepareSandboxes: graph.prepareSandboxes }),
        ...(graph?.sandboxPreparedArtifacts !== undefined && {
          preparedArtifacts: graph.sandboxPreparedArtifacts,
        }),
      },
    }),
    settings: () => compiledSettings(bundle),
  });
}

function resolveSessionUsageLimit(
  bundle: Pick<CompiledBundle, "graph" | "resolvedAgent">,
): SessionUsageLimitSetting | undefined {
  const limit =
    bundle.resolvedAgent.config?.limits?.sessionUsage ??
    bundle.graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.limits?.sessionUsage;
  return limit === false ? () => false : limit;
}

function compiledSettings(bundle: CompiledBundle): SessionAgentSettings {
  const config = bundle.resolvedAgent.config;
  return settingsOf({
    compactionModel: bundle.turnAgent.compactionModel,
    compactionThresholdPercent: config?.compaction?.thresholdPercent,
    eagerToolExecution: config?.experimental?.eagerToolExecution,
    modelCallsPerStep: config?.experimental?.workflow?.modelCallsPerStep,
    reasoning: bundle.turnAgent.reasoning,
    retention: config?.experimental?.workflow?.retention,
    sessionTimeoutMs: config?.limits?.sessionTimeoutMs,
    sessionUsage: () => resolveSessionUsageLimit(bundle),
    workflowVm:
      config?.experimental?.workflow?.vm ??
      bundle.graph?.nodesByNodeId?.get(ROOT_RUNTIME_AGENT_NODE_ID)?.agent.config?.experimental
        ?.workflow?.vm,
  });
}

export async function agentContentsOf(bundle: CompiledBundle): Promise<AgentLayers> {
  const agent = bundle.resolvedAgent;
  const model = await loadDynamicModelLayer(bundle);
  const staticModel = staticModelLayer(bundle);
  const compactionModel = compactionModelLayer(bundle.turnAgent.compactionModel);
  const compaction = agent.config?.experimental?.compaction;
  const harness = stackOf(
    [
      ...(compaction === undefined
        ? []
        : [
            {
              harness: defineHarness({ compact: adaptCompactionStrategy(compaction) }),
              label: agent.config?.source?.logicalPath ?? "agent.ts",
            },
          ]),
      { harness: defaultEveHarness, implicit: true, label: "eve" },
    ],
    (result) => resolveEveDynamicModel(result, bundle),
  );
  const sandboxProvider = owningSandboxProviderFromBundle(bundle);
  const skillRoot = modelSkillRootForProvider(sandboxProvider);
  const agentApproval =
    bundle.graph?.nodesByNodeId !== undefined
      ? resolveAgentApproval(bundle)
      : agent.config?.approval;
  const channels = agent.channels ?? [];
  const toolNode = dynamicToolNodeInfoOf(bundle);
  const connectionNode = {
    staticEntryNames: [
      ...(bundle.toolRegistry?.toolsByName?.keys() ?? []),
      ...(bundle.subagentRegistry?.subagentsByName?.keys() ?? []),
      ...(bundle.subagentRegistry?.dynamicResolvers ?? []).map((dynamic) => dynamic.name),
    ],
  };
  const subagentNode = {
    modelMetadata: bundle.modelMetadata,
    ...(bundle.nodeId !== undefined && { nodeId: bundle.nodeId }),
    ...(bundle.turnAgent?.model !== undefined && { parentModel: bundle.turnAgent.model }),
    staticToolNames: toolNode.staticToolNames,
  };
  const hookAgent =
    bundle.turnAgent?.id !== undefined
      ? { name: bundle.turnAgent.id, nodeId: bundle.nodeId }
      : undefined;
  const memoryOptions = {
    ...(agent.metadata?.appRoot !== undefined && { appRoot: agent.metadata.appRoot }),
    ...(bundle.turnAgent?.compactionModel?.id !== undefined && {
      compactionModelId: bundle.turnAgent.compactionModel.id,
    }),
    ...(bundle.turnAgent?.model?.id !== undefined && {
      defaultModelId: bundle.turnAgent.model.id,
    }),
    ...(bundle.nodeId !== undefined && { nodeId: bundle.nodeId }),
  };
  const skillResolvers = declared(agent, "skill");
  const installSkills = createSkillFileSync(skillResolvers);
  const toolLayers = declared(agent, "tool").map((resolver) => toolLayerFor(resolver, toolNode));
  const scheduleToolLayers = scheduleToolsLayers(
    declared(agent, "schedules").filter((collection) => collection.offersTools === true),
    toolNode,
  );
  const dynamicSubagentLayers = (bundle.subagentRegistry?.dynamicResolvers ?? []).map((resolver) =>
    subagentLayerFor(resolver, subagentNode),
  );
  const trackDynamicTools =
    toolLayers.length > 0 || dynamicSubagentLayers.length > 0 || scheduleToolLayers.length > 0;
  return {
    ...(agentApproval !== undefined && { agentApproval }),
    channels,
    connections: declared(agent, "connection").map((resolver) =>
      connectionLayerFor(resolver, connectionNode),
    ),
    harness,
    layers: {
      catalog: catalogLayerFor({
        ...(agentApproval !== undefined && { agentApproval }),
        channels,
        skillRoot,
        trackDynamicTools,
      }),
      instructions: instructionsLayerFor(agent.instructions ?? []),
      parentModel: parentModelLayerFor(bundle),
      skills: skillsLayerFor({
        ...(bundle.nodeId !== undefined && { nodeId: bundle.nodeId }),
        sandboxProvider,
        skills: agent.skills ?? [],
      }),
      standaloneCatalog: standaloneCatalogLayerFor({
        ...(agentApproval !== undefined && { agentApproval }),
        channels,
      }),
      workspace: workspaceLayerFor({
        sandboxProvider,
        workspaceSpec: bundle.turnAgent?.workspaceSpec,
      }),
    },
    files: {
      dynamicSubagents: dynamicSubagentLayers,
      hooks: declared(agent, "hook").map((hook) => hookLayer(hook, hookAgent)),
      memory: [
        ...declared(agent, "memory").map((memory) => memoryLayer(memory, memoryOptions)),
        ...declared(agent, "memory")
          .filter((memory) => memory.offersTools === true)
          .map((memory) => memoryToolsLayer(memory, memoryOptions)),
      ],
      scheduleTools: scheduleToolLayers,
    },
    instructions: declared(agent, "instructions").map(dynamicInstructionsLayer),
    model: [compactionModel, staticModel, model].filter((layer) => layer !== undefined),
    skills: skillResolvers.map((resolver) =>
      skillLayer(resolver, { install: installSkills, sandboxProvider }),
    ),
    tools: toolLayers,
  };
}

function scheduleToolsLayers(
  collections: readonly ResolvedScheduleCollection[],
  toolNode?: DynamicToolNodeInfo,
): readonly HarnessLayer[] {
  const scoped = new Map<string, ResolvedScheduleCollection[]>();
  const layers: HarnessLayer[] = [];
  for (const collection of collections) {
    const slug = scheduleCollectionToolSlot(collection);
    const source = { logicalPath: `tools/${slug}.ts`, slug };
    if (collection.namedScope === undefined) {
      layers.push(
        toolsLayer(
          source,
          async () => {
            const { scheduleCollectionTools } = await import("#schedules/tools/collection.js");
            return scheduleCollectionTools(collection.definition, collection.name);
          },
          toolNode,
        ),
      );
      continue;
    }
    const scopes = scoped.get(slug);
    if (scopes !== undefined) {
      scopes.push(collection);
      continue;
    }
    const opened = [collection];
    scoped.set(slug, opened);
    layers.push(
      toolsLayer(
        source,
        async () => {
          const { scheduleScopesTools } = await import("#schedules/tools/collection.js");
          return scheduleScopesTools(
            opened.map((scope) => ({
              collection: scope.name,
              definition: scope.definition,
              scope: scope.namedScope!.name,
              description: scope.namedScope!.description,
            })),
            slug,
          );
        },
        toolNode,
      ),
    );
  }
  return layers;
}
