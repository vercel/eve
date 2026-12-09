import type {
  ChannelRoutePlan,
  ExtensionMountMetadata,
  HostBuildMetadata,
} from "#compiler/host-metadata.js";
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

import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";

export { ROOT_RUNTIME_AGENT_NODE_ID };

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
  readonly channelRoutes?: ChannelRoutePlan;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly extensionMounts?: readonly ExtensionMountMetadata[];
  readonly hostMetadata?: HostBuildMetadata;
  readonly id: string;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly prepareSandboxes?: () => Promise<void>;
  readonly sandboxPreparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
}

export interface AgentNodeBundle {
  readonly adapterRegistry: RuntimeAdapterRegistry;
  readonly agentGraph?: AgentGraph;
  readonly appRoot?: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly extensionMounts?: readonly ExtensionMountMetadata[];
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata?: HostBuildMetadata;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly node?: ResolvedRuntimeAgentNode;
  readonly nodeId?: string;
  readonly prepareSandboxes?: () => Promise<void>;
  readonly resolvedAgent: ResolvedAgent;
  readonly sandboxPreparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
  readonly subagentRegistry: RuntimeSubagentRegistry;
  readonly toolRegistry: RuntimeToolRegistry;
  readonly turnAgent: RuntimeTurnAgent;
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
    compiledArtifactsSource: graph.compiledArtifactsSource,
    ...(graph.extensionMounts !== undefined && { extensionMounts: graph.extensionMounts }),
    graph: { nodesByNodeId: graph.nodesByNodeId, root: node },
    ...(graph.hostMetadata !== undefined && { hostMetadata: graph.hostMetadata }),
    modelMetadata: graph.modelMetadata,
    node,
    ...(nodeId !== ROOT_RUNTIME_AGENT_NODE_ID && { nodeId }),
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
