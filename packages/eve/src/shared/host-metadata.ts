import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import type { ChannelRouteMethod } from "#shared/channel-route-method.js";
import type { WorkspaceResourceRoot } from "#runtime/types.js";
import type {
  AgentSourceComposition,
  AgentSourceDescriptor,
  AgentSourceOwner,
  CompiledModuleBinding,
} from "#shared/agent-source.js";
import type { AgentWorkflowWorldDefinition, ModelRouting } from "#shared/agent-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import type { VercelConnectMetadata } from "#shared/vercel-connect-metadata.js";

export interface ChannelRouteDescriptor extends Readonly<ModuleSourceRef> {
  readonly adapterKind?: string;
  readonly cors?: NormalizedChannelCorsOptions;
  readonly kind: "channel";
  readonly manifest?: JsonObject;
  readonly method: ChannelRouteMethod;
  readonly name: string;
  readonly urlPath: string;
  readonly vercelConnect?: VercelConnectMetadata;
}

export interface ChannelPreflightRoute {
  readonly cors: NormalizedChannelCorsOptions;
  readonly method: "OPTIONS";
  readonly sourceIds: readonly string[];
  readonly urlPath: string;
}

export interface ShadowedChannelRoute {
  readonly method: ChannelRouteMethod;
  readonly source: AgentSourceDescriptor;
  readonly urlPath: string;
  readonly winnerSourceId: string;
}

export interface ChannelRoutePlan {
  readonly effective: readonly ChannelRouteDescriptor[];
  readonly preflight: readonly ChannelPreflightRoute[];
  readonly shadowed: readonly ShadowedChannelRoute[];
}

export interface SandboxWorkspaceSource {
  readonly logicalPath: string;
  readonly rootEntries: readonly string[];
  readonly sourceId: string;
  readonly sourcePath: string;
}

export interface ExtensionMountMetadata {
  readonly externalDependencies: readonly string[];
  readonly mountId: string;
  readonly mountLogicalPath: string;
  readonly mountSourceId: string;
  readonly mountSourcePath: string;
  readonly namespace: string;
  readonly packageName: string;
  readonly programmaticImport?: {
    readonly config: JsonObject;
    readonly entryPath: string;
    readonly specifier: string;
  };
  readonly sourceRoot: string;
  readonly specifier: string;
}

export interface HostRemoteAgentMetadata extends Readonly<ModuleSourceRef> {
  readonly binding: CompiledModuleBinding;
  readonly description: string;
  readonly name: string;
  readonly nodeId: string;
  readonly owner: AgentSourceOwner;
  readonly parentNodeId: string;
  readonly path: string;
  readonly tool?: boolean | "deferred";
  readonly url?: string;
}

export interface HostSubagentMetadata extends Readonly<ModuleSourceRef> {
  readonly configResolver?: ModuleSourceRef;
  readonly description?: string;
  readonly entryPath: string;
  readonly name: string;
  readonly nodeId: string;
  readonly owner: AgentSourceOwner;
  readonly parentNodeId: string;
  readonly rootPath: string;
}

export interface HostNodeMetadata {
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly bindings: Readonly<Record<string, CompiledModuleBinding>>;
  readonly channelRoutes: ChannelRoutePlan;
  readonly extensionMounts: readonly ExtensionMountMetadata[];
  readonly externalDependencies: readonly string[];
  readonly modelRouting?: ModelRouting;
  readonly remoteAgents: readonly HostRemoteAgentMetadata[];
  readonly sandboxProviderName?: string;
  readonly sandboxWorkspaces: readonly SandboxWorkspaceSource[];
  readonly sourceComposition: AgentSourceComposition;
  readonly workspaceResourceRoot: WorkspaceResourceRoot;
}

export interface HostBuildMetadata {
  readonly agentName: string;
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly diagnosticsSummary: DiscoverDiagnosticsSummary;
  readonly extensionMounts: readonly ExtensionMountMetadata[];
  readonly externalDependencies: readonly string[];
  readonly nodes: Readonly<Record<string, HostNodeMetadata>>;
  readonly subagents: readonly HostSubagentMetadata[];
  readonly workflowWorld?: AgentWorkflowWorldDefinition;
}
