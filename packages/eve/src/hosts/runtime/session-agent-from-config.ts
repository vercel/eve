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
import { isDisabledToolSentinel } from "#tools/definition.js";
import { isFrameworkTool } from "#tools/provided/framework-tool.js";
import { createCompiledChannelRoutePlan } from "#compiler/channel-route-plan.js";
import { createDefaultRootChannels } from "#compiler/default-channels.js";
import { getBoundSandboxEnvironment, isSandboxEnvironment } from "#context/sandbox-environment.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { agentConfigRoster, createDirectChildRuntime } from "#execution/agent-sessions/roster.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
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
  subagentNodeIdSegments,
  toServerCoreAgentInput,
} from "./inline-agent-plan.js";
import { normalizeInlineSandbox } from "./inline-sandbox.js";

const PARENT_SANDBOX_SYMBOL = Symbol.for("eve.sandbox-parent-definition");

function isParentSandboxConfig(sandbox: unknown): boolean {
  return typeof sandbox === "function" && Reflect.get(sandbox, PARENT_SANDBOX_SYMBOL) === true;
}

export interface SessionAgentFromConfigOptions {
  readonly appRoot?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id?: string;
  readonly isTargetConfig?: boolean;
  readonly parentSandbox?: {
    readonly nodeId: string;
    readonly registry: import("#sandbox/registry.js").RuntimeSandboxRegistry;
  };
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
  const segments = subagentNodeIdSegments(nodeId);
  if (segments.length === 0) {
    return root;
  }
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
  const sandboxGraph = {
    nodesByNodeId: new Map(
      [...childConfigs.entries()].map(([childNodeId, childDef]) => [
        childNodeId,
        {
          sandboxRegistry: {
            sandbox:
              childDef.sandbox !== undefined
                ? {
                    definition: {
                      kind: isParentSandboxConfig(childDef.sandbox)
                        ? ("parent" as const)
                        : ("independent" as const),
                    },
                  }
                : null,
          },
        },
      ]),
    ),
  };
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
      const inheritedSandbox =
        sandboxInfo !== undefined
          ? { nodeId: resolvedNodeId, registry: sandboxInfo.registry }
          : parentSandbox;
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
        ...(inheritedSandbox !== undefined && { parentSandbox: inheritedSandbox }),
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
  const parentSandbox = (() => {
    if (options.parentSandbox !== undefined) return options.parentSandbox;
    if (options.isTargetConfig === true || resolvedNodeId === ROOT_RUNTIME_AGENT_NODE_ID) {
      return undefined;
    }
    const segments = subagentNodeIdSegments(resolvedNodeId);
    if (segments.length === 0) return undefined;
    let cursorDef = flattenAgentConfigExtensions(rawConfig);
    let cursorNodeId: string = ROOT_RUNTIME_AGENT_NODE_ID;
    let inherited:
      | {
          readonly nodeId: string;
          readonly registry: import("#sandbox/registry.js").RuntimeSandboxRegistry;
        }
      | undefined;
    for (const seg of segments) {
      if (cursorDef.sandbox !== undefined) {
        const info = normalizeInlineSandbox(
          cursorDef.sandbox,
          cursorDef.name ?? name,
          cursorNodeId,
          sandboxAppRoot,
          undefined,
          inherited,
        );
        inherited = { nodeId: cursorNodeId, registry: info.registry };
      }
      const nextSub = cursorDef.subagents?.[seg];
      if (!nextSub || typeof nextSub !== "object" || isRemoteAgentDefinition(nextSub)) break;
      cursorDef = flattenAgentConfigExtensions(nextSub as RuntimeAgentDefinition);
      cursorNodeId = configSubagentNodeId(cursorNodeId, seg);
    }
    return inherited;
  })();
  const sandboxInfo =
    def.sandbox !== undefined
      ? normalizeInlineSandbox(
          def.sandbox,
          name,
          resolvedNodeId,
          sandboxAppRoot,
          undefined,
          parentSandbox,
        )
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
          description:
            selection.prepared.description ??
            (selection.kind === "remote" ? selection.remoteAgent.description : undefined) ??
            "",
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
          graph: sandboxGraph,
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
          ...(options.preparedArtifacts === undefined && {
            prepareSandboxes: async () => {
              preparedSandboxManifest = await sandboxInfo.prepare();
            },
          }),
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
    source:
      options.compiledArtifactsSource ??
      createMemoryRuntimeCompiledArtifactsSource({
        agentConfig: rootDef,
        appRoot: sandboxAppRoot,
        hostMetadata:
          options.hostMetadata ??
          createMinimalHostMetadata({
            agentConfig: rootDef,
            agentName: def.name ?? options.name ?? name,
            appRoot: sandboxAppRoot,
          }),
        id: `memory:${options.id ?? name}:${revision}`,
        metadata: null,
        modelMetadata: {
          fetchedAt: null,
          kind: "eve-model-metadata",
          models: [],
          providerAliases: {},
          version: 1,
        },
        sandboxAppRoot,
      }),
  });
  return agent;
}

function extractSandboxProviderName(
  sandbox: RuntimeAgentDefinition["sandbox"],
): string | undefined {
  if (sandbox === undefined) return undefined;
  if (isSandboxEnvironment(sandbox)) return sandbox.provider;
  if (typeof sandbox === "function") return getBoundSandboxEnvironment(sandbox)?.provider;
  if (typeof sandbox === "object" && sandbox !== null && "environment" in sandbox) {
    const env = (sandbox as { readonly environment?: unknown }).environment;
    if (isSandboxEnvironment(env)) return env.provider;
  }
  return undefined;
}

export function createMinimalHostMetadata(input: {
  readonly agentConfig?: RuntimeAgentDefinition;
  readonly agentName: string;
  readonly agentRoot?: string;
  readonly appRoot: string;
}): HostBuildMetadata {
  const agentRoot = input.agentRoot ?? `${input.appRoot}/agent`;
  const sandboxProviderName = extractSandboxProviderName(input.agentConfig?.sandbox);
  const channels = resolveChannelsFromConfig(
    { ...createDefaultRootChannels(), ...input.agentConfig?.channels },
    input.agentName,
  );
  const channelRoutes = createCompiledChannelRoutePlan({
    channels: channels.map((ch) => ({
      ...(ch.adapter?.kind !== undefined && { adapterKind: ch.adapter.kind }),
      ...(ch.cors !== undefined && { cors: ch.cors }),
      exportName: ch.exportName ?? "default",
      kind: "channel" as const,
      ...(ch.manifest !== undefined && { manifest: ch.manifest }),
      logicalPath: ch.logicalPath,
      method: ch.method,
      name: ch.name,
      sourceId: ch.sourceId,
      sourceKind: "module" as const,
      urlPath: ch.urlPath,
      ...(ch.vercelConnect !== undefined && { vercelConnect: ch.vercelConnect }),
    })),
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
  });
  const externalDependencies = [
    ...((
      input.agentConfig as
        | { readonly build?: { readonly externalDependencies?: readonly string[] } }
        | undefined
    )?.build?.externalDependencies ?? []),
  ];
  const toolBindings = Object.entries(input.agentConfig?.tools ?? {}).map(
    ([toolName, toolEntry]) => {
      const isFramework = isFrameworkTool(toolEntry);
      const sourceId = `tool:${toolName}`;
      return [
        sourceId,
        {
          backing: {
            kind: "programmatic" as const,
            moduleId: sourceId,
            registryId: input.agentName,
            revision: "inline",
          },
          logicalPath: `tools/${toolName}.ts`,
          owner: isFramework
            ? ({ feature: "default-tools", kind: "framework" } as const)
            : ({ kind: "application" } as const),
          usage: { compile: false, runtimeEntry: true },
        },
      ] as const;
    },
  );
  const disabledToolEntries = Object.entries(input.agentConfig?.tools ?? {})
    .filter(([, toolEntry]) => isDisabledToolSentinel(toolEntry))
    .map(([toolName]) => ({
      kind: "disabled" as const,
      source: {
        backing: {
          kind: "programmatic" as const,
          moduleId: `tool:${toolName}`,
          registryId: input.agentName,
          revision: "inline",
        },
        form: "direct" as const,
        layer: "application" as const,
        logicalPath: `tools/${toolName}.ts`,
        owner: { kind: "application" as const },
        sourceId: `tool:${toolName}`,
      },
    }));
  const bindings = Object.fromEntries([
    ...channels.map((ch) => [
      ch.sourceId,
      {
        backing: {
          kind: "programmatic" as const,
          moduleId: ch.sourceId,
          registryId: input.agentName,
          revision: "inline",
        },
        logicalPath: ch.logicalPath,
        owner:
          ch.name === "eve" || ch.name === "home"
            ? ({ feature: ch.name, kind: "framework" } as const)
            : ({ kind: "application" } as const),
        usage: { compile: false, runtimeEntry: true },
      },
    ]),
    ...toolBindings,
  ]);
  return {
    agentName: input.agentName,
    agentRoot,
    appRoot: input.appRoot,
    diagnosticsSummary: { errors: 0, warnings: 0 },
    extensionMounts: [],
    externalDependencies,
    nodes: {
      [ROOT_COMPILED_AGENT_NODE_ID]: {
        agentRoot,
        appRoot: input.appRoot,
        bindings,
        channelRoutes,
        extensionMounts: [],
        externalDependencies,
        remoteAgents: [],
        ...(sandboxProviderName !== undefined && { sandboxProviderName }),
        sandboxWorkspaces: [],
        sourceComposition: { entries: disabledToolEntries },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    },
    subagents: [],
  };
}
