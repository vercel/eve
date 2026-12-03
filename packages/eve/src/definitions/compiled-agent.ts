import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { compiledDelegates } from "#execution/agent-sessions/metadata.js";
import { compiledAgentRoster } from "#execution/agent-sessions/roster.js";
import { resolveSessionUsageLimit } from "#execution/effective-agent-config.js";
import {
  registerCodeWorkflow,
  type CodeWorkflowFunction as WorkflowFunction,
} from "#execution/in-process/code-workflows.js";
import { memoryDefinition, memoryToolsDefinition } from "#memory/definition.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#runtime/cache-key.js";
import { serializeDurableCompiledArtifactsSource } from "#runtime/durable-compiled-artifacts-source.js";
import {
  createAgentNodeBundle,
  registerAgentGraph,
  type AgentGraph,
  type AgentNodeBundle,
} from "#runtime/graph.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import type {
  SessionAgent,
  SessionAgentReference,
  SessionAgentSettings,
} from "#runtime/sessions/session-agent.js";
import { declared, type ResolvedScheduleCollection } from "#runtime/types.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";
import { type AgentContents, settingsOf } from "./agent-definitions.js";
import { createSessionAgent } from "./session-agent.js";
import { connectionDefinition } from "./connections.js";
import type { Definition } from "./definition.js";
import { hookDefinition } from "./hooks.js";
import { instructionsDefinition } from "./instructions.js";
import { agentModel, loadModelDefinition } from "./model.js";
import { skillDefinition } from "./skills.js";
import { subagentDefinition } from "./subagents.js";
import { toolDefinition, toolsDefinition } from "./tools.js";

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
  for (const { node, nodeId } of entries) {
    const modules = graph.moduleMap?.nodes[nodeId]?.modules;
    for (const entry of node.toolRegistry.toolsByName.values()) {
      const handling = entry.prepared.behavior?.handling;
      if (handling?.kind !== "dispatch" || handling.target.kind !== "workflow-tool-call") {
        continue;
      }
      const { entryPoint, workflowId } = handling.target;
      const definition =
        entry.definition.workflowDefinition ??
        modules?.[entry.prepared.sourceId]?.default ??
        entry.definition;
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
  if (
    graph.compiledArtifactsSource === undefined ||
    graph.compiledArtifactsSource.kind === "memory"
  ) {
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

function resolveBundleReference(
  bundle: AgentNodeBundle,
  graph: AgentGraph | undefined,
  runtimeReferenceId: string | undefined,
): SessionAgentReference {
  if (runtimeReferenceId !== undefined) {
    return { id: runtimeReferenceId, kind: "runtime" };
  }
  if (
    bundle.compiledArtifactsSource !== undefined &&
    bundle.compiledArtifactsSource.kind !== "memory"
  ) {
    return {
      kind: "bundle",
      nodeId: bundle.nodeId,
      source: serializeDurableCompiledArtifactsSource(bundle.compiledArtifactsSource),
    };
  }
  if (graph !== undefined) {
    return {
      graphId: registerAgentGraph(graph),
      kind: "graph",
      ...(bundle.nodeId !== undefined && { nodeId: bundle.nodeId }),
    };
  }
  return {
    kind: "bundle",
    nodeId: bundle.nodeId,
    source: serializeDurableCompiledArtifactsSource(bundle.compiledArtifactsSource!),
  };
}

function createSessionAgentFromBundle(
  bundle: AgentNodeBundle,
  graph: AgentGraph | undefined,
  runtimeReferenceId: string | undefined,
): SessionAgent {
  return createSessionAgent({
    adapters: bundle.adapterRegistry,
    compiled: bundle,
    connections: () => {
      const node = (bundle.node ?? bundle.graph.root).agent;
      if (node === undefined) return undefined;
      const hasDynamic = node.definitions.some(({ kind }) => kind === "connection");
      return node.connections.length === 0 && !hasDynamic ? undefined : node.connections;
    },
    contents: () => agentContentsOf(bundle),
    delegates: (ctx) => compiledDelegates(bundle, ctx),
    id: () => bundle.turnAgent.id,
    name: () => bundle.resolvedAgent.config?.name,
    nodeId: () => bundle.nodeId,
    reference: () => resolveBundleReference(bundle, graph, runtimeReferenceId),
    revision: async () => {
      const deploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
      if (deploymentId) return `deployment:${deploymentId}`;
      if (bundle.compiledArtifactsSource !== undefined) {
        return await resolveRuntimeCompiledArtifactsVersionedCacheKey(
          bundle.compiledArtifactsSource,
        );
      }
      return graph?.id ?? bundle.turnAgent.id;
    },
    roster: (dynamicSelections) => compiledAgentRoster(bundle, dynamicSelections),
    sandbox: async () => {
      await graph?.prepareSandboxes?.();
      return {
        registry: (bundle.node ?? bundle.graph.root).sandboxRegistry,
        template: {
          ...(graph !== undefined && { appRoot: graph.appRoot }),
          ...(bundle.compiledArtifactsSource !== undefined && {
            compiledArtifactsSource: bundle.compiledArtifactsSource,
          }),
          ...(graph?.sandboxPreparedArtifacts !== undefined && {
            preparedArtifacts: graph.sandboxPreparedArtifacts,
          }),
        },
      };
    },
    settings: () => compiledSettings(bundle),
  });
}

function compiledSettings(bundle: CompiledBundle): SessionAgentSettings {
  const config = bundle.resolvedAgent.config;
  return settingsOf({
    compactionModel: bundle.turnAgent.compactionModel,
    compactionStrategy: config?.experimental?.compaction,
    compactionThresholdPercent: config?.compaction?.thresholdPercent,
    modelCallsPerStep: config?.experimental?.workflow?.modelCallsPerStep,
    reasoning: bundle.turnAgent.reasoning,
    retention: config?.experimental?.workflow?.retention,
    sessionTimeoutMs: config?.limits?.sessionTimeoutMs,
    sessionUsage: () => resolveSessionUsageLimit(bundle),
  });
}

export async function agentContentsOf(bundle: CompiledBundle): Promise<AgentContents> {
  const agent = bundle.resolvedAgent;
  const model = await loadModelDefinition(bundle);
  const staticModel = agentModel(bundle);
  return {
    connections: declared(agent, "connection").map(connectionDefinition),
    files: {
      dynamicSubagents: bundle.subagentRegistry.dynamicResolvers.map(subagentDefinition),
      hooks: declared(agent, "hook").map(hookDefinition),
      memory: [
        ...declared(agent, "memory").map(memoryDefinition),
        ...declared(agent, "memory")
          .filter((memory) => memory.offersTools === true)
          .map(memoryToolsDefinition),
      ],
      scheduleTools: scheduleToolsDefinitions(
        declared(agent, "schedules").filter((collection) => collection.offersTools === true),
      ),
    },
    instructions: declared(agent, "instructions").map(instructionsDefinition),
    model: [staticModel, model].filter((definition) => definition !== undefined),
    skills: declared(agent, "skill").map(skillDefinition),
    tools: declared(agent, "tool").map(toolDefinition),
  };
}

function scheduleToolsDefinitions(
  collections: readonly ResolvedScheduleCollection[],
): readonly Definition[] {
  const scoped = new Map<string, ResolvedScheduleCollection[]>();
  const definitions: Definition[] = [];
  for (const collection of collections) {
    const slug = scheduleCollectionToolSlot(collection);
    const source = { logicalPath: `tools/${slug}.ts`, slug };
    if (collection.namedScope === undefined) {
      definitions.push(
        toolsDefinition(source, async () => {
          const { scheduleCollectionTools } = await import("#context/schedule-collection-tools.js");
          return scheduleCollectionTools(collection.definition, collection.name);
        }),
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
    definitions.push(
      toolsDefinition(source, async () => {
        const { scheduleScopesTools } = await import("#context/schedule-collection-tools.js");
        return scheduleScopesTools(
          opened.map((scope) => ({
            collection: scope.name,
            definition: scope.definition,
            scope: scope.namedScope!.name,
            description: scope.namedScope!.description,
          })),
          slug,
        );
      }),
    );
  }
  return definitions;
}
