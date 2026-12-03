import type { CompiledChannelRoutePlan } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createResolvedRuntimeTurnAgent, type RuntimeTurnAgent } from "#runtime/agent/bootstrap.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import {
  createRuntimeSandboxRegistry,
  type RuntimeSandboxRegistry,
} from "#runtime/sandbox/registry.js";
import {
  createRuntimeSubagentRegistry,
  type RuntimeSubagentRegistry,
} from "#runtime/subagents/registry.js";
import { createRuntimeToolRegistry, type RuntimeToolRegistry } from "#runtime/tools/registry.js";
import type {
  ResolvedAgent,
  ResolvedChannelDefinition,
  ResolvedRuntimeDelegationNode,
} from "#runtime/types.js";
import type { WorkspaceRuntimeSpec } from "#runtime/workspace/types.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export const ROOT_RUNTIME_AGENT_NODE_ID = "__root__";

export interface ResolvedRuntimeAgentNode {
  readonly agent: ResolvedAgent;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly nodeId: string;
  readonly sandboxRegistry: RuntimeSandboxRegistry;
  readonly sourceId?: string;
  readonly subagentRegistry: RuntimeSubagentRegistry;
  readonly toolRegistry: RuntimeToolRegistry;
  readonly turnAgent: RuntimeTurnAgent;
}

export interface ResolvedAgentGraphBundle {
  readonly nodesByNodeId: ReadonlyMap<string, ResolvedRuntimeAgentNode>;
  readonly root: ResolvedRuntimeAgentNode;
}

export interface AgentGraph extends ResolvedAgentGraphBundle {
  readonly adapterRegistry: RuntimeAdapterRegistry;
  readonly appRoot: string;
  readonly channelRoutes?: CompiledChannelRoutePlan;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly id: string;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly moduleMap?: CompiledModuleMap;
  readonly prepareSandboxes?: () => Promise<void>;
  readonly sandboxPreparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
}

export interface AgentNodeBundle {
  readonly adapterRegistry: RuntimeAdapterRegistry;
  readonly agentGraph?: AgentGraph;
  readonly appRoot?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly graph: ResolvedAgentGraphBundle;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly moduleMap?: CompiledModuleMap;
  readonly node?: ResolvedRuntimeAgentNode;
  readonly nodeId?: string;
  readonly prepareSandboxes?: () => Promise<void>;
  readonly resolvedAgent: ResolvedAgent;
  readonly sandboxPreparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
  readonly subagentRegistry: RuntimeSubagentRegistry;
  readonly toolRegistry: RuntimeToolRegistry;
  readonly turnAgent: RuntimeTurnAgent;
}

const MAX_REGISTERED_AGENT_GRAPHS = 1_000;

const registeredAgentGraphs = eveGlobal(
  "eve.runtime.agent-graphs",
  () => new Map<string, AgentGraph>(),
);

export function registerAgentGraph(graph: AgentGraph): string {
  registeredAgentGraphs.delete(graph.id);
  registeredAgentGraphs.set(graph.id, graph);
  while (registeredAgentGraphs.size > MAX_REGISTERED_AGENT_GRAPHS) {
    const oldestKey = registeredAgentGraphs.keys().next().value;
    if (oldestKey === undefined) break;
    registeredAgentGraphs.delete(oldestKey);
  }
  return graph.id;
}

export function resolveAgentGraph(graphId: string): AgentGraph {
  const graph = registeredAgentGraphs.get(graphId);
  if (graph === undefined) {
    throw new Error(
      `AgentGraph "${graphId}" is no longer registered in this process (graphs cannot be resumed across processes without compiled artifacts).`,
    );
  }
  return graph;
}

export function getResolvedRuntimeAgentNode(
  bundle: ResolvedAgentGraphBundle,
  nodeId: string = ROOT_RUNTIME_AGENT_NODE_ID,
): ResolvedRuntimeAgentNode {
  const node = bundle.nodesByNodeId.get(nodeId);
  if (node === undefined) {
    throw new Error(`Missing runtime agent node "${nodeId}" in resolved agent graph.`);
  }
  return node;
}

export function createAgentNodeBundle(
  graph: AgentGraph,
  nodeId: string = ROOT_RUNTIME_AGENT_NODE_ID,
): AgentNodeBundle {
  const node = getResolvedRuntimeAgentNode(graph, nodeId);
  return {
    adapterRegistry: graph.adapterRegistry,
    agentGraph: graph,
    appRoot: graph.appRoot,
    ...(graph.compiledArtifactsSource !== undefined && {
      compiledArtifactsSource: graph.compiledArtifactsSource,
    }),
    graph,
    modelMetadata: graph.modelMetadata,
    ...(graph.moduleMap !== undefined && { moduleMap: graph.moduleMap }),
    node,
    nodeId,
    ...(graph.prepareSandboxes !== undefined && { prepareSandboxes: graph.prepareSandboxes }),
    resolvedAgent: node.agent,
    ...(graph.sandboxPreparedArtifacts !== undefined && {
      sandboxPreparedArtifacts: graph.sandboxPreparedArtifacts,
    }),
    subagentRegistry: node.subagentRegistry,
    toolRegistry: node.toolRegistry,
    turnAgent: node.turnAgent,
  };
}

export function collectResolvedChannels(
  graph: ResolvedAgentGraphBundle,
): readonly ResolvedChannelDefinition[] {
  const channels: ResolvedChannelDefinition[] = [];
  for (const node of graph.nodesByNodeId.values()) {
    channels.push(...node.channels);
  }
  return channels;
}

export async function assembleRuntimeAgentNode(input: {
  readonly agent: ResolvedAgent;
  readonly agentId?: string;
  readonly disabledToolNames: readonly string[];
  readonly nodeId: string;
  readonly sourceId?: string;
  readonly subagents: readonly ResolvedRuntimeDelegationNode[];
}): Promise<ResolvedRuntimeAgentNode> {
  const toolRegistry = await createRuntimeToolRegistry(
    { tools: input.agent.tools },
    { deferSelfAgent: input.agent.config?.tool === "deferred", nodeId: input.nodeId },
  );
  const sandboxRegistry = createRuntimeSandboxRegistry({
    sandbox: input.agent.sandbox,
    workspaceResourceRoot: input.agent.workspaceResourceRoot,
  });
  const subagentRegistry = createRuntimeSubagentRegistry({
    disabledToolNames: input.disabledToolNames,
    reservedToolNames: toolRegistry.preparedTools.map((tool) => tool.name),
    subagents: input.subagents,
  });
  return {
    agent: input.agent,
    channels: input.agent.channels,
    nodeId: input.nodeId,
    sandboxRegistry,
    ...(input.sourceId !== undefined && { sourceId: input.sourceId }),
    subagentRegistry,
    toolRegistry,
    turnAgent: createResolvedRuntimeTurnAgent({
      agent: input.agent,
      id: input.agentId,
      nodeId: input.nodeId,
      tools: [...toolRegistry.preparedTools, ...subagentRegistry.preparedTools],
    }),
  };
}

export function attachInheritedSandboxWorkspaceResources(input: {
  readonly nodesByNodeId: ReadonlyMap<string, ResolvedRuntimeAgentNode>;
  readonly parentNodeIdByChildNodeId: ReadonlyMap<string, string>;
  readonly toNodeId?: (nodeId: string) => string;
  readonly wrapError?: (message: string, nodeId: string) => Error;
}): void {
  const toNodeId = input.toNodeId ?? ((id) => id);
  const fail = input.wrapError ?? ((message) => new Error(message));
  const resolveOwner = (nodeId: string): ResolvedRuntimeAgentNode => {
    const node = input.nodesByNodeId.get(toNodeId(nodeId));
    if (node === undefined) throw fail(`Missing parent runtime node "${nodeId}".`, nodeId);
    if (node.sandboxRegistry.sandbox.definition.kind !== "parent") return node;
    const parentId = input.parentNodeIdByChildNodeId.get(nodeId);
    if (parentId === undefined)
      throw fail(`Inherited sandbox node "${nodeId}" has no parent.`, nodeId);
    return resolveOwner(parentId);
  };

  for (const [nodeId, node] of input.nodesByNodeId) {
    if (node.sandboxRegistry.sandbox.definition.kind !== "parent") continue;
    const label = node.sandboxRegistry.sandbox.definition.logicalPath;
    if (node.agent.definitions.some(({ kind }) => kind === "skill")) {
      throw fail(
        `Sandbox "${label}" selects parent.sandbox but agent node "${nodeId}" defines dynamic skills. Remove the child dynamic skills or give the child its own sandbox.`,
        nodeId,
      );
    }
    const parentNodeId = input.parentNodeIdByChildNodeId.get(nodeId);
    if (parentNodeId === undefined) {
      throw fail(
        `Sandbox "${label}" selects parent.sandbox but agent node "${nodeId}" has no parent. ` +
          "Only a declared subagent can share its parent's sandbox with defineParentSandbox(). Give this agent its own sandbox with defineSandbox() and an exported environment.",
        nodeId,
      );
    }
    const owner = resolveOwner(parentNodeId);
    (node.sandboxRegistry.sandbox as { inheritance?: unknown }).inheritance = {
      definition: owner.sandboxRegistry.sandbox.definition,
      nodeId: owner.nodeId,
      workspaceResourceRoot: owner.sandboxRegistry.sandbox.workspaceResourceRoot,
    };
    (node.turnAgent as { workspaceSpec: WorkspaceRuntimeSpec }).workspaceSpec =
      owner.agent.workspaceSpec;
  }
}
