import type { AgentInfoResult, AgentInfoSource } from "#client/agent-info-schema.js";
import type { HostBuildMetadata, HostNodeMetadata } from "#shared/host-metadata.js";
import type { AgentSourceOwner, CompiledModuleBinding } from "#compiler/source-graph.js";
import type { AgentInfoData } from "#internal/nitro/routes/agent-info/load-agent-info-data.js";
import {
  type GatewayCredentialPresence,
  resolveModelEndpointStatus,
} from "#internal/resolve-model-endpoint-status.js";
import type { ChatGptAuthState } from "#models/openai/chatgpt/token-broker.js";
import type { ResolvedRuntimeAgentNode } from "#compiler/resolve/graph.js";
import { declared } from "#compiler/types.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { JsonObject } from "#shared/json.js";
import { serializeInputSchema, serializeOutputSchema } from "#tools/schema.js";

export type AgentInfoResponse = AgentInfoResult;

function toChatGptEndpoint(state: ChatGptAuthState | undefined) {
  if (state === undefined) return undefined;
  const endpoint = { state: state.kind };
  if (state.kind === "ready" && state.accountLabel !== undefined) {
    return { ...endpoint, accountLabel: state.accountLabel };
  }
  return endpoint;
}

export function buildAgentInfoResponse(
  data: AgentInfoData,
  input: {
    readonly mode: "development" | "production";
    readonly gatewayCredentials: GatewayCredentialPresence;
    readonly chatgptAuth?: ChatGptAuthState;
  },
): AgentInfoResponse {
  const { graph, hostMetadata } = data;
  const rootNode = graph.root;
  const rootAgent = rootNode.agent;
  const rootConfig = rootAgent.config!;
  const rootMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
  const configSource = toModuleSource(rootMeta, rootConfig.source!);
  if (configSource.binding === undefined) {
    throw new Error(`Compiled config source "${rootConfig.source!.sourceId}" has no binding.`);
  }
  const composition = collectCompositionDiagnostics(hostMetadata);
  const remoteAgents = collectRemoteAgents(hostMetadata);
  const routing = rootMeta.modelRouting ?? rootConfig.modelRouting;

  return {
    agent: {
      agentRoot: rootAgent.metadata.agentRoot,
      appRoot: rootAgent.metadata.appRoot,
      config: { ...configSource, binding: configSource.binding },
      description: rootConfig.description,
      model:
        rootConfig.dynamicModel === undefined
          ? {
              contextWindowTokens: rootConfig.model.contextWindowTokens,
              endpoint: resolveModelEndpointStatus(
                routing!,
                input.gatewayCredentials,
                toChatGptEndpoint(input.chatgptAuth),
              ),
              id: rootConfig.model.id,
              providerOptions: projectProviderOptionsForInfo(rootConfig.model.providerOptions),
              reasoning: rootConfig.reasoning,
              routing: routing!,
              source:
                rootConfig.model.source === undefined
                  ? undefined
                  : toModuleSource(rootMeta, rootConfig.model.source),
            }
          : {
              reasoning: rootConfig.reasoning,
              routing: {
                kind: "dynamic",
                resolver: renderDynamicResolver(rootMeta, {
                  ...rootConfig.dynamicModel,
                  slug: "model",
                }),
              },
            },
      name: rootConfig.name,
      nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    },
    capabilities: { devRoutes: input.mode === "development" },
    channels: {
      routes: rootMeta.channelRoutes.effective.map((route) => ({
        ...toModuleSource(rootMeta, route),
        adapterKind: route.adapterKind,
        method: route.method,
        name: route.name,
        urlPath: route.urlPath,
      })),
      shadowed: [...rootMeta.channelRoutes.shadowed],
    },
    composition,
    connections: rootAgent.connections.map((connection) => ({
      ...toModuleSource(rootMeta, connection),
      connectionName: connection.connectionName,
      description: connection.description,
      hasApproval: false,
      hasAuthorization: connection.vercelConnect !== undefined,
      hasHeaders: false,
      protocol: connection.protocol,
      url: connection.url,
    })),
    diagnostics: {
      discoveryErrors: hostMetadata.diagnosticsSummary.errors,
      discoveryWarnings: hostMetadata.diagnosticsSummary.warnings,
    },
    hooks: declared(rootAgent, "hook").map((hook) => ({
      ...toModuleSource(rootMeta, hook),
      eventNames: Object.keys(hook.events),
      slug: hook.slug,
    })),
    instructions: {
      dynamic: declared(rootAgent, "instructions").map((resolver) =>
        renderDynamicResolver(rootMeta, resolver),
      ),
      static: rootAgent.instructions.map((definition) => ({
        ...toOwnedSource(rootMeta, definition),
        content: definition.content,
        name: definition.name,
        role: definition.role,
      })),
    },
    kernelEffects: projectPreparedKernelEffects(rootNode),
    kind: "eve-agent-info",
    memories: declared(rootAgent, "memory").map((memory) => ({
      ...toModuleSource(rootMeta, memory),
      description: memory.description,
      slot: memory.slot,
    })),
    mode: input.mode,
    remoteAgents: {
      entries: remoteAgents,
      total: remoteAgents.length,
    },
    sandbox: {
      ...toModuleSource(rootMeta, rootAgent.sandbox),
      provider: rootAgent.sandbox.providerName,
      environmentExportName: rootAgent.sandbox.environmentExportName,
      revisionHash: rootAgent.sandbox.revisionHash,
    },
    schedules: (rootAgent.schedules ?? []).map((schedule) => ({
      ...toOwnedSource(rootMeta, schedule),
      cron: schedule.cron,
      ...(schedule.timezone !== undefined && { timezone: schedule.timezone }),
      hasRun: schedule.hasRun,
      markdown: schedule.markdown,
      name: schedule.name,
    })),
    skills: {
      dynamic: declared(rootAgent, "skill").map((resolver) =>
        renderDynamicResolver(rootMeta, resolver),
      ),
      static: rootAgent.skills.map((skill) => ({
        ...toOwnedSource(rootMeta, skill),
        description: skill.description,
        license: skill.license,
        markdown: skill.content,
        metadata: skill.metadata,
        name: skill.name,
      })),
    },
    subagents: {
      local: hostMetadata.subagents.map((subagent) => {
        const subNode = graph.nodesByNodeId.get(subagent.nodeId)!;
        const subMeta = hostMetadata.nodes[subagent.nodeId]!;
        const projected = {
          ...toOwnedSource(rootMeta, subagent),
          description: subagent.description,
          entryPath: subagent.entryPath,
          name: subagent.name,
          nodeId: subagent.nodeId,
          parentNodeId: subagent.parentNodeId,
          rootPath: subagent.rootPath,
          summary: summarizeNode(subNode, subMeta),
        };
        if (subagent.configResolver === undefined) return projected;
        return {
          ...projected,
          configResolver: renderDynamicResolver(subMeta, {
            ...subagent.configResolver,
            slug: "config",
          }),
        };
      }),
      total: hostMetadata.subagents.length,
    },
    tools: {
      dynamic: declared(rootAgent, "tool").map((resolver) =>
        renderDynamicResolver(rootMeta, resolver),
      ),
      static: rootAgent.tools.map((tool) => {
        const hasExecute =
          tool.execute !== undefined ||
          tool.behavior?.handling?.kind === "workflow-tool" ||
          tool.behavior?.handling?.kind === "dispatch";
        const serializedOutput = serializeOutputSchema(tool.outputSchema);
        return {
          ...toModuleSource(rootMeta, tool),
          description: tool.description,
          hasAuth: false,
          hasExecute,
          hasModelOutputProjection:
            tool.hasModelOutputProjection ?? tool.toModelOutput !== undefined,
          hasOutputSchema: serializedOutput !== undefined,
          inputSchema: serializeInputSchema(tool.inputSchema) ?? null,
          name: tool.name,
          outputSchema: serializedOutput,
          requiresApproval: tool.approval !== undefined,
        };
      }),
    },
    version: 5,
    workspace: {
      resourceRoot: rootAgent.workspaceResourceRoot,
      rootEntries: [...rootAgent.workspaceResourceRoot.rootEntries],
    },
  };
}

function projectProviderOptionsForInfo(
  providerOptions: Record<string, JsonObject> | undefined,
): Record<string, JsonObject> | undefined {
  if (providerOptions?.gateway?.serviceTier !== "priority") return undefined;
  return { gateway: { serviceTier: "priority" } };
}

function toSource(
  node: HostNodeMetadata,
  source: {
    readonly exportName?: string;
    readonly logicalPath: string;
    readonly owner?: AgentSourceOwner;
    readonly sourceId: string;
    readonly sourceKind: string;
  },
  requireBinding = true,
): AgentInfoSource {
  const binding = node.bindings[source.sourceId];
  if (requireBinding && binding === undefined) {
    throw new Error(`Compiled source "${source.sourceId}" has no binding.`);
  }
  const owner = binding?.owner ?? source.owner;
  if (owner === undefined) throw new Error(`Compiled source "${source.sourceId}" has no owner.`);
  return sourceProjection(source, owner, binding);
}

function sourceProjection(
  source: {
    readonly exportName?: string;
    readonly logicalPath: string;
    readonly sourceId: string;
    readonly sourceKind: string;
  },
  owner: AgentSourceOwner,
  binding?: CompiledModuleBinding,
): AgentInfoSource {
  const sourceKind =
    source.sourceKind === "markdown" ||
    source.sourceKind === "module" ||
    source.sourceKind === "skill-package"
      ? source.sourceKind
      : (() => {
          throw new Error(`Unsupported compiled source kind "${source.sourceKind}".`);
        })();
  return {
    ...(binding !== undefined && {
      binding: { backing: binding.backing, logicalPath: binding.logicalPath, owner: binding.owner },
    }),
    ...(source.exportName !== undefined && { exportName: source.exportName }),
    logicalPath: source.logicalPath,
    owner,
    sourceId: source.sourceId,
    sourceKind,
  };
}

const toModuleSource = (
  node: HostNodeMetadata,
  source: Parameters<typeof toSource>[1],
): AgentInfoSource => toSource(node, source, true);

const toOwnedSource = (
  node: HostNodeMetadata,
  source: Parameters<typeof toSource>[1],
): AgentInfoSource => toSource(node, source, false);

const renderDynamicResolver = (
  node: HostNodeMetadata,
  resolver: {
    readonly exportName?: string;
    readonly logicalPath: string;
    readonly slug: string;
    readonly sourceId: string;
    readonly sourceKind: "module";
  },
) => ({ ...toModuleSource(node, resolver), slug: resolver.slug });

function summarizeNode(node: ResolvedRuntimeAgentNode, meta: HostNodeMetadata) {
  return {
    channels: meta.channelRoutes.effective.length,
    connections: node.agent.connections.length,
    hooks: declared(node.agent, "hook").length,
    instructions: node.agent.instructions.length,
    memories: declared(node.agent, "memory").length,
    schedules: (node.agent.schedules ?? []).length,
    skills: node.agent.skills.length,
    tools: node.agent.tools.length,
  };
}

function collectRemoteAgents(hostMetadata: HostBuildMetadata) {
  return Object.values(hostMetadata.nodes).flatMap((node) =>
    node.remoteAgents.map((remote) => ({
      ...sourceProjection(remote, remote.owner, remote.binding),
      description: remote.description,
      name: remote.name,
      nodeId: remote.nodeId,
      parentNodeId: remote.parentNodeId,
      url: remote.url,
    })),
  );
}

function collectCompositionDiagnostics(hostMetadata: HostBuildMetadata) {
  const entries = Object.values(hostMetadata.nodes).flatMap(
    (node) => node.sourceComposition.entries,
  );
  const projected = entries.map((entry) => {
    const diagnostic = {
      kind: entry.kind,
      logicalPath: entry.source.logicalPath,
      owner: entry.source.owner,
      sourceId: entry.source.sourceId,
    };
    if (entry.kind === "shadowed") {
      return { ...diagnostic, winnerSourceId: entry.winnerSourceId };
    }
    return diagnostic;
  });
  return {
    disabled: projected.filter((entry) => entry.kind === "disabled"),
    shadowed: projected.filter((entry) => entry.kind === "shadowed"),
  };
}

function projectPreparedKernelEffects(
  node: ResolvedRuntimeAgentNode,
): AgentInfoResponse["kernelEffects"] {
  const effects: AgentInfoResponse["kernelEffects"][number][] = [];
  for (const tool of node.agent.tools) {
    const behavior = tool.behavior;
    const handling = behavior?.handling;
    if (behavior === undefined || handling === undefined) continue;

    switch (handling.kind) {
      case "dispatch":
        effects.push({
          action: handling.action === "self-agent" ? "subagent-call" : handling.action,
          audience: [...behavior.availability],
          kind: "dispatch",
          sourceId: tool.sourceId,
        });
        break;
      case "provider-tool":
        effects.push({
          audience: [...behavior.availability],
          kind: "provider-tool",
          sourceId: tool.sourceId,
        });
        break;
      case "workflow-tool":
        effects.push({
          action: "workflow-tool-call",
          audience: [...behavior.availability],
          kind: "dispatch",
          sourceId: tool.sourceId,
        });
        break;
      default: {
        const _exhaustive: never = handling;
        throw new Error(`Unsupported compiled tool handling: ${String(_exhaustive)}`);
      }
    }
  }
  return effects;
}
