import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRuntimeAdapterRegistry } from "#channel/registry.js";
import { resolveConnectionValue } from "#compiler/resolve/resources.js";
import { settingsOf } from "#compiler/stack/compiled-stack.js";
import type {
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedRuntimeDelegationNode,
} from "#compiler/types.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { agentConfigRoster, createDirectChildRuntime } from "#execution/agent-sessions/roster.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { DynamicSubagentAgentConfig } from "#subagents/dynamic-agent-config.js";
import {
  createRuntimeSubagentRegistry,
  type RuntimeSubagentRegistry,
} from "#subagents/registry.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

import type { RuntimeAgentDefinition } from "./blueprint.js";
import {
  configSubagentNodeId,
  flattenAgentConfigExtensions,
  resolveChannelsFromConfig,
  toServerCoreAgentInput,
} from "./inline-agent-plan.js";
import { normalizeInlineSandbox } from "./inline-sandbox.js";

export interface SessionAgentFromConfigOptions {
  readonly appRoot?: string;
  readonly id?: string;
  readonly name?: string;
  readonly nodeId?: string;
  readonly revision?: string;
  readonly runtimeReferenceId?: string;
}

function buildSubagentRegistry(
  def: RuntimeAgentDefinition,
  agentName: string,
  parentNodeId: string | undefined,
): {
  readonly childConfigs: ReadonlyMap<string, RuntimeAgentDefinition>;
  readonly registry: RuntimeSubagentRegistry;
} {
  const childConfigs = new Map<string, RuntimeAgentDefinition>();
  const nodes: ResolvedRuntimeDelegationNode[] = [];

  for (const [subName, entry] of Object.entries(def.subagents ?? {})) {
    const childNodeId = configSubagentNodeId(parentNodeId, subName);
    const baseMeta = {
      exportName: "default" as const,
      logicalPath: `${childNodeId}.ts`,
      name: subName,
      nodeId: childNodeId,
      sourceId: `inline:${agentName}:subagent:${subName}`,
      sourceKind: "module" as const,
    };
    if (isDynamicSentinel(entry)) {
      nodes.push({
        ...baseMeta,
        dynamic: {
          evaluate: dynamicEvaluate(entry),
          logicalPath: baseMeta.logicalPath,
          sourceId: baseMeta.sourceId,
          sourceKind: "module",
        },
        kind: "subagent",
      });
      continue;
    }
    if (isRemoteAgentDefinition(entry)) {
      nodes.push({
        ...baseMeta,
        ...(entry.auth !== undefined && { auth: entry.auth }),
        description: entry.description ?? `Remote agent ${subName}.`,
        ...(entry.forwardPrincipal !== undefined && { forwardPrincipal: entry.forwardPrincipal }),
        ...(entry.headers !== undefined && { headers: entry.headers }),
        kind: "remote",
        path: entry.path ?? "/api/eve",
        ...(typeof entry.url === "function" && { resolveUrl: entry.url }),
        ...(entry.tool !== undefined && { tool: entry.tool }),
        url: typeof entry.url === "string" ? entry.url : "",
      });
      continue;
    }
    childConfigs.set(childNodeId, entry);
    nodes.push({
      ...baseMeta,
      description: entry.description ?? `Subagent ${subName}.`,
      kind: "subagent",
      ...(entry.tool !== undefined && { tool: entry.tool }),
    });
  }

  return {
    childConfigs,
    registry: createRuntimeSubagentRegistry({ subagents: nodes }),
  };
}

export function sessionAgentFromConfig(
  rawConfig: RuntimeAgentDefinition,
  options: SessionAgentFromConfigOptions = {},
): SessionAgent {
  const def = flattenAgentConfigExtensions(rawConfig);
  const name = options.name ?? def.name ?? options.id ?? def.id ?? "agent";
  const instanceId = crypto.randomUUID();
  const id = options.id ?? def.id ?? `config:${name}:${instanceId}`;
  const nodeId = options.nodeId;
  const resolvedNodeId = nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const revision = options.revision ?? `config:${id}:${instanceId}`;
  const channels: readonly ResolvedChannelDefinition[] = resolveChannelsFromConfig(
    def.channels,
    name,
  );
  const adapters = createRuntimeAdapterRegistry({ channels });

  const staticConnections: ResolvedConnectionDefinition[] = [];
  let hasDynamicConnections = false;
  for (const [connectionName, entry] of Object.entries(def.connections ?? {})) {
    const resolved = resolveConnectionValue(
      {
        connectionName,
        exportName: "default",
        logicalPath: `connections/${connectionName}.ts`,
        sourceId: `inline:${name}:connection:${connectionName}`,
        sourceKind: "module",
      },
      entry,
      { kind: "application" },
    );
    if (resolved.kind === "dynamic") hasDynamicConnections = true;
    else staticConnections.push(resolved.definition);
  }
  const hasConnections = staticConnections.length > 0 || hasDynamicConnections;

  const { childConfigs, registry: subagentRegistry } = buildSubagentRegistry(def, name, nodeId);
  const childAgentCache = new Map<string, SessionAgent>();
  const resolveChildAgent = (
    childNodeId: string,
    dynamicConfig?: DynamicSubagentAgentConfig,
  ): SessionAgent | undefined => {
    const existing = childAgentCache.get(childNodeId);
    if (existing !== undefined) return existing;
    const childDef = childConfigs.get(childNodeId);
    const childName = childNodeId.split("/").at(-1) ?? "subagent";
    if (childDef !== undefined) {
      const child = sessionAgentFromConfig(childDef, {
        appRoot: options.appRoot,
        id: `${id}:${childNodeId}`,
        name: childDef.name ?? childName,
        nodeId: childNodeId,
        revision,
      });
      childAgentCache.set(childNodeId, child);
      return child;
    }
    if (dynamicConfig !== undefined) {
      const dynamicDef: RuntimeAgentDefinition = {
        ...(def.approval !== undefined && { approval: def.approval }),
        ...(dynamicConfig.compaction !== undefined && {
          compaction: {
            ...(dynamicConfig.compaction.model !== undefined && {
              model: dynamicConfig.compaction.model.id,
            }),
            ...(dynamicConfig.compaction.thresholdPercent !== undefined && {
              threshold: dynamicConfig.compaction.thresholdPercent,
            }),
          },
        }),
        description: dynamicConfig.description,
        ...(dynamicConfig.limits !== undefined && { limits: dynamicConfig.limits }),
        model: dynamicConfig.model.id,
        ...(dynamicConfig.model.contextWindowTokens !== undefined && {
          modelContextWindowTokens: dynamicConfig.model.contextWindowTokens,
        }),
        ...(dynamicConfig.reasoning !== undefined && { reasoning: dynamicConfig.reasoning }),
        ...(dynamicConfig.tool !== undefined && { tool: dynamicConfig.tool }),
      };
      return sessionAgentFromConfig(dynamicDef, {
        appRoot: options.appRoot,
        id: `${id}:${childNodeId}`,
        name: childName,
        nodeId: childNodeId,
        revision,
      });
    }
    return undefined;
  };

  const sandboxAppRoot =
    options.appRoot ??
    join(tmpdir(), `eve-config-sandbox-${name.replace(/[^a-zA-Z0-9._-]+/g, "_")}-${instanceId}`);
  const sandboxInfo =
    def.sandbox !== undefined
      ? normalizeInlineSandbox(def.sandbox, name, resolvedNodeId, sandboxAppRoot)
      : undefined;
  let preparedSandboxManifest: Awaited<
    ReturnType<NonNullable<typeof sandboxInfo>["prepare"]>
  > | null = null;

  const referenceId =
    options.runtimeReferenceId ?? `config:${id}:${nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID}`;

  return createSessionAgent({
    adapters,
    channels: () => channels,
    config: def,
    connections: () => (hasConnections ? staticConnections : undefined),
    delegates: (ctx) => {
      const result: Record<string, WorkflowAgentMetadata> = {};
      for (const [subName, entry] of subagentRegistry.subagentsByName) {
        result[subName] = { description: entry.prepared?.description ?? "" };
      }
      for (const selection of Object.values(readDynamicSubagentSelections(ctx))) {
        result[selection.prepared.name] = {
          description: selection.prepared.description ?? "",
        };
      }
      return result;
    },
    harness: async () => {
      const core = createCoreAgent(toServerCoreAgentInput(def, name, undefined, nodeId));
      return core.harness;
    },
    id: () => id,
    name: () => def.name ?? options.name ?? name,
    nodeId: () => nodeId,
    reference: () => ({ id: referenceId, kind: "runtime" }),
    resolveModel: (ref) => resolveRuntimeModelReference(ref),
    revision: async () => revision,
    roster: (dynamicSelections) =>
      agentConfigRoster(
        {
          nodeId,
          resolveChildRuntime: createDirectChildRuntime(resolveChildAgent),
          subagentRegistry,
        },
        dynamicSelections,
      ),
    sandbox: async () => {
      if (sandboxInfo === undefined) return undefined;
      return {
        registry: sandboxInfo.registry,
        template: {
          appRoot: sandboxAppRoot,
          prepareSandboxes: async () => {
            preparedSandboxManifest = await sandboxInfo.prepare();
          },
          preparedArtifacts: () => preparedSandboxManifest,
        },
      };
    },
    settings: () =>
      settingsOf({
        compactionThresholdPercent: def.compaction?.threshold,
        eagerToolExecution: def.experimental?.eagerToolExecution,
        modelCallsPerStep: def.experimental?.workflow?.modelCallsPerStep,
        reasoning: def.reasoning,
        retention: def.experimental?.workflow?.retention,
        sessionTimeoutMs: def.limits?.sessionTimeoutMs,
        sessionUsage: () => def.limits?.sessionUsage,
      }),
  });
}
