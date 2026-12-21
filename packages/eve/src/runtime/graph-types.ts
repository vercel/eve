import type { ModelMetadata } from "#internal/model-catalog.js";
import type { RuntimeTurnAgent } from "#runtime/agent/bootstrap.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import type { PreparedRuntimeDelegationTool } from "#runtime/sessions/turn.js";
import type { RuntimeToolRegistry } from "#runtime/tools/registry.js";
import type {
  ResolvedAgent,
  ResolvedChannelDefinition,
  ResolvedDynamicSubagentDefinition,
  ResolvedRuntimeDelegationNode,
} from "#runtime/types.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import type {
  ChannelRoutePlan,
  ExtensionMountMetadata,
  HostBuildMetadata,
} from "#shared/host-metadata.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export interface ResolvedRuntimeAgentNode {
  readonly agent: ResolvedAgent;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly disabledToolNames?: readonly string[];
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

export interface RuntimeRegisteredSubagent {
  readonly definition: ResolvedRuntimeDelegationNode;
  readonly prepared?: PreparedRuntimeDelegationTool;
}

export interface ResolvedDynamicSubagentResolver extends ResolvedDynamicSubagentDefinition {
  readonly kind: "subagent";
  readonly name: string;
  readonly nodeId: string;
  readonly tool?: AgentToolExposure;
}

export interface RuntimeSubagentRegistry {
  readonly dynamicNodeIds: ReadonlySet<string>;
  readonly dynamicResolvers: readonly ResolvedDynamicSubagentResolver[];
  readonly preparedTools: readonly PreparedRuntimeDelegationTool[];
  readonly subagentsByName: ReadonlyMap<string, RuntimeRegisteredSubagent>;
  readonly subagentsByNodeId: ReadonlyMap<string, RuntimeRegisteredSubagent>;
}
