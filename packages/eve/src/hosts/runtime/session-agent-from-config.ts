import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveAgentApproval } from "#approval/resolve-approval.js";
import type { Approval } from "#approval/definition.js";
import { createRuntimeAdapterRegistry } from "#channel/registry.js";
import { settingsOf } from "#compiler/stack/compiled-stack.js";
import type {
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedRuntimeDelegationNode,
} from "#compiler/types.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { agentConfigRoster, createDirectChildRuntime } from "#execution/agent-sessions/roster.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent, SessionAgentReference } from "#execution/session/session-agent.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import type { ModelMetadata } from "#compiler/model-catalog.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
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
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id?: string;
  readonly isTargetConfig?: boolean;
  readonly modelMetadata?: () => Promise<ModelMetadata>;
  readonly name?: string;
  readonly nodeId?: string;
  readonly preparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
  readonly revision?: string;
  readonly rootApproval?: Approval;
  readonly rootSessionUsage?: NonNullable<RuntimeAgentDefinition["limits"]>["sessionUsage"];
  readonly runtimeReferenceId?: string;
}

function findConfigForNodeId(
  root: RuntimeAgentDefinition,
  nodeId: string | undefined,
): RuntimeAgentDefinition {
  if (nodeId === undefined || nodeId === ROOT_RUNTIME_AGENT_NODE_ID || nodeId === "root") {
    return root;
  }
  const segments = nodeId.includes("::")
    ? nodeId.split("::").map((part) => part.replace(/^subagents\//, "").replace(/^subagent:/, ""))
    : nodeId.split("/").filter((part, index) => !(index % 2 === 0 && part === "subagents"));
  let current = flattenAgentConfigExtensions(root);
  for (const segment of segments) {
    const next = current.subagents?.[segment];
    if (next === undefined || isDynamicSentinel(next) || isRemoteAgentDefinition(next)) {
      throw new Error(`Subagent node "${nodeId}" could not be found in agent config.`);
    }
    current = flattenAgentConfigExtensions(next);
  }
  return current;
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
  const rootDef = flattenAgentConfigExtensions(rawConfig);
  const targetConfig =
    options.nodeId !== undefined && options.isTargetConfig !== true
      ? findConfigForNodeId(rootDef, options.nodeId)
      : rootDef;
  const effectiveApproval = resolveAgentApproval(
    options.rootApproval ?? rootDef.approval,
    options.nodeId !== undefined ? targetConfig.approval : undefined,
  );
  const effectiveSessionUsage =
    targetConfig.limits?.sessionUsage !== undefined
      ? targetConfig.limits.sessionUsage
      : (options.rootSessionUsage ?? rootDef.limits?.sessionUsage);
  const def: RuntimeAgentDefinition = {
    ...targetConfig,
    ...(effectiveApproval !== undefined && { approval: effectiveApproval }),
    ...(effectiveSessionUsage !== undefined &&
      effectiveSessionUsage !== targetConfig.limits?.sessionUsage && {
        limits: { ...targetConfig.limits, sessionUsage: effectiveSessionUsage },
      }),
  };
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
    if (childNodeId === ROOT_RUNTIME_AGENT_NODE_ID || childNodeId === resolvedNodeId) {
      return agent;
    }
    const existing = childAgentCache.get(childNodeId);
    if (existing !== undefined) return existing;
    const childDef = childConfigs.get(childNodeId);
    const childName = childNodeId.split("/").at(-1) ?? "subagent";
    if (childDef !== undefined) {
      const child = sessionAgentFromConfig(rawConfig, {
        appRoot: options.appRoot,
        ...(options.compiledArtifactsSource !== undefined && {
          compiledArtifactsSource: options.compiledArtifactsSource,
        }),
        ...(options.hostMetadata !== undefined && { hostMetadata: options.hostMetadata }),
        id: `${id}:${childNodeId}`,
        ...(options.modelMetadata !== undefined && { modelMetadata: options.modelMetadata }),
        name: childDef.name ?? childName,
        nodeId: childNodeId,
        ...(options.preparedArtifacts !== undefined && {
          preparedArtifacts: options.preparedArtifacts,
        }),
        revision,
        rootApproval: effectiveApproval,
        ...(effectiveSessionUsage !== undefined && { rootSessionUsage: effectiveSessionUsage }),
      });
      childAgentCache.set(childNodeId, child);
      return child;
    }
    if (dynamicConfig !== undefined) {
      const dynamicDef: RuntimeAgentDefinition = {
        ...(effectiveApproval !== undefined && { approval: effectiveApproval }),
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
        ...(options.compiledArtifactsSource !== undefined && {
          compiledArtifactsSource: options.compiledArtifactsSource,
        }),
        ...(options.hostMetadata !== undefined && { hostMetadata: options.hostMetadata }),
        id: `${id}:${childNodeId}`,
        isTargetConfig: true,
        ...(options.modelMetadata !== undefined && { modelMetadata: options.modelMetadata }),
        name: childName,
        nodeId: childNodeId,
        ...(options.preparedArtifacts !== undefined && {
          preparedArtifacts: options.preparedArtifacts,
        }),
        revision,
        rootApproval: effectiveApproval,
        ...(effectiveSessionUsage !== undefined && { rootSessionUsage: effectiveSessionUsage }),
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

  const durableSource =
    options.compiledArtifactsSource !== undefined &&
    options.compiledArtifactsSource.kind !== "memory"
      ? options.compiledArtifactsSource
      : undefined;
  const referenceId =
    options.runtimeReferenceId ?? `config:${id}:${nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID}`;
  const reference: SessionAgentReference =
    options.runtimeReferenceId !== undefined
      ? { id: options.runtimeReferenceId, kind: "runtime" }
      : durableSource !== undefined
        ? { kind: "bundle", ...(nodeId !== undefined && { nodeId }), source: durableSource }
        : { id: referenceId, kind: "runtime" };

  const agent = createSessionAgent({
    adapters,
    ...(options.appRoot !== undefined && { appRoot: options.appRoot }),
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
    ...(options.hostMetadata !== undefined && { hostMetadata: options.hostMetadata }),
    id: () => id,
    ...(options.modelMetadata !== undefined && { modelMetadata: options.modelMetadata }),
    name: () => def.name ?? options.name ?? name,
    nodeId: () => nodeId,
    reference: () => reference,
    resolveModel: (ref) => resolveRuntimeModelReference(ref),
    revision: async () => revision,
    roster: (dynamicSelections) =>
      agentConfigRoster(
        {
          ...(options.modelMetadata !== undefined && { modelMetadata: options.modelMetadata }),
          nodeId,
          resolveChildRuntime:
            durableSource !== undefined
              ? (target, overrides) => ({
                  agentSessionRuntimeOverrides: overrides,
                  compiledArtifactsSource: durableSource,
                  dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
                  nodeId: target.action.nodeId,
                })
              : createDirectChildRuntime(resolveChildAgent),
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
          ...(options.compiledArtifactsSource !== undefined && {
            compiledArtifactsSource: options.compiledArtifactsSource,
          }),
          prepareSandboxes: async () => {
            preparedSandboxManifest = await sandboxInfo.prepare();
          },
          preparedArtifacts: () => options.preparedArtifacts?.() ?? preparedSandboxManifest,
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
        workflowVm: def.experimental?.workflow?.vm ?? rootDef.experimental?.workflow?.vm,
      }),
    ...(options.compiledArtifactsSource !== undefined && {
      source: options.compiledArtifactsSource,
    }),
  });
  return agent;
}
