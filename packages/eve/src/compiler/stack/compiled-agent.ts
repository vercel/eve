import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { compiledDelegates } from "#execution/agent-sessions/metadata.js";
import { compiledAgentRoster } from "#execution/agent-sessions/roster.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";
import {
  registerCodeWorkflow,
  type CodeWorkflowFunction as WorkflowFunction,
} from "#hosts/local/code-workflows.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#runtime/cache-key.js";
import { createAgentNodeBundle, type AgentGraph, type AgentNodeBundle } from "#runtime/graph.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { type SessionAgent, type SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import type { AgentLayers } from "./compiled-stack.js";
import { settingsOf } from "./settings.js";
import { createSessionAgent } from "#definitions/session-agent.js";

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
    harness: async () => {
      const [{ buildCompiledAgentHarness }, { memoryLayer, memoryToolsLayer }] = await Promise.all([
        import("./compiled-agent-harness.js"),
        import("#memory/definition.js"),
      ]);
      return await buildCompiledAgentHarness(bundle, { memoryLayer, memoryToolsLayer });
    },
    id: () => bundle.turnAgent.id,
    name: () => bundle.resolvedAgent.config?.name,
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
    sandbox: async () => {
      await graph?.prepareSandboxes?.();
      return {
        registry: (bundle.node ?? bundle.graph.root).sandboxRegistry,
        template: {
          ...(graph !== undefined && { appRoot: graph.appRoot }),
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          ...(graph?.sandboxPreparedArtifacts !== undefined && {
            preparedArtifacts: graph.sandboxPreparedArtifacts,
          }),
        },
      };
    },
    settings: () => compiledSettings(bundle),
  });
}

function resolveSessionUsageLimit(
  bundle: Pick<CompiledBundle, "graph" | "resolvedAgent">,
): SessionUsageLimit | undefined {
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
    modelCallsPerStep: config?.experimental?.workflow?.modelCallsPerStep,
    reasoning: bundle.turnAgent.reasoning,
    retention: config?.experimental?.workflow?.retention,
    sessionTimeoutMs: config?.limits?.sessionTimeoutMs,
    sessionUsage: () => resolveSessionUsageLimit(bundle),
  });
}

export async function agentContentsOf(bundle: CompiledBundle): Promise<AgentLayers> {
  const [{ agentContentsOf: loadAgentContents }, { memoryLayer, memoryToolsLayer }] =
    await Promise.all([import("./compiled-agent-harness.js"), import("#memory/definition.js")]);
  return await loadAgentContents(bundle, { memoryLayer, memoryToolsLayer });
}
