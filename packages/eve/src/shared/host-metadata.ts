import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph-types.js";
import type { ChannelRouteMethod } from "#shared/channel-route-method.js";
import type { ResolvedScheduleCollection, WorkspaceResourceRoot } from "#compiler/types.js";
import type {
  AgentModuleBinding,
  AgentSourceComposition,
  AgentSourceDescriptor,
  AgentSourceOwner,
  CompiledModuleBinding,
} from "#shared/agent-source.js";
import type {
  AgentWorkflowVmDefinition,
  AgentWorkflowWorldDefinition,
  ModelRouting,
} from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { JsonObject } from "#shared/json.js";
import { stripLogicalPathExtension } from "#shared/logical-path.js";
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
  readonly workflowVm?: AgentWorkflowVmDefinition;
  readonly workflowWorld?: AgentWorkflowWorldDefinition;
}

export interface BuildGraphInput {
  readonly hostScheduleCollections?: ReadonlyMap<string, ResolvedScheduleCollection>;
}

export interface BundledAgentEntry {
  readonly agentName: string;
  readonly buildGraph: (input?: BuildGraphInput) => Promise<ResolvedAgentGraphBundle>;
  readonly extensionMounts: readonly ExtensionMountMetadata[];
  readonly hostMetadata: HostBuildMetadata;
}

export function bindingMountId(binding: AgentModuleBinding): string | undefined {
  return binding.backing.mountId;
}

export function extensionOverridePaths(
  hostMetadata: Pick<HostBuildMetadata, "nodes">,
): ReadonlyMap<string, string> {
  return new Map(
    Object.values(hostMetadata.nodes).flatMap((node) =>
      [
        ...Object.values(node.bindings),
        ...node.remoteAgents.map((remote) => remote.binding),
      ].flatMap((binding) =>
        binding.backing.kind === "filesystem" &&
        binding.owner.kind === "application" &&
        bindingMountId(binding) !== undefined
          ? [[binding.backing.sourcePath, bindingMountId(binding)!] as const]
          : [],
      ),
    ),
  );
}

export const deriveResourceRootEntries = (
  sandboxWorkspaces: readonly SandboxWorkspaceSource[],
): readonly string[] =>
  [...new Set(sandboxWorkspaces.flatMap((w) => w.rootEntries))].sort((a, b) => a.localeCompare(b));

export const createCompiledSubagentNodeId = (parentNodeId: string, sourceId: string): string =>
  parentNodeId === ROOT_COMPILED_AGENT_NODE_ID ? sourceId : `${parentNodeId}::${sourceId}`;

export function disabledToolNames(sourceComposition: AgentSourceComposition): readonly string[] {
  return sourceComposition.entries.flatMap((entry) => {
    if (entry.kind !== "disabled" || !entry.source.logicalPath.startsWith("tools/")) return [];
    return [
      stripLogicalPathExtension(entry.source.logicalPath)
        .replace(/^tools\//, "")
        .replaceAll("/", "-"),
    ];
  });
}
