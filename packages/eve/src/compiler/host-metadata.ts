import type { AgentModuleBinding, AgentSourceComposition } from "#compiler/source-graph.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import type { ResolvedScheduleCollection } from "#runtime/types.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type {
  ExtensionMountMetadata,
  HostBuildMetadata,
  SandboxWorkspaceSource,
} from "#shared/host-metadata.js";

export type {
  ChannelPreflightRoute,
  ChannelRouteDescriptor,
  ChannelRoutePlan,
  ExtensionMountMetadata,
  HostBuildMetadata,
  HostNodeMetadata,
  HostRemoteAgentMetadata,
  HostSubagentMetadata,
  SandboxWorkspaceSource,
  ShadowedChannelRoute,
} from "#shared/host-metadata.js";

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
