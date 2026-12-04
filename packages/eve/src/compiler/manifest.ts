import type { z } from "#compiled/zod/index.js";
import type {
  compiledAgentManifestSchema,
  compiledAgentNodeManifestSchema,
  compiledAgentResourcesSchema,
  compiledChannelDefinitionSchema,
  compiledChannelPreflightDefinitionSchema,
  compiledChannelRoutePlanSchema,
  compiledConnectionDefinitionSchema,
  compiledDefinitionSchema,
  compiledExtensionMountSchema,
  compiledRemoteAgentNodeSchema,
  compiledSandboxDefinitionSchema,
  compiledSandboxWorkspaceSchema,
  compiledScheduleCollectionDefinitionSchema,
  compiledScheduleDefinitionSchema,
  compiledShadowedChannelRouteSchema,
  compiledToolDefinitionSchema,
  compiledWorkspaceResourceRootSchema,
} from "#compiler/manifest-schema.js";
import type {
  AgentSourceComposition,
  AgentSourceOwner,
  CompiledModuleBinding,
} from "#compiler/source-graph.js";
import {
  validateCompiledAgentManifest,
  validateCompiledAgentResources,
} from "#compiler/validate-artifact.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import type {
  AgentBuildDefinition,
  InternalAgentCompactionDefinition,
  InternalAgentDefinition,
  InternalAgentModelDefinition,
  ModelRouting,
} from "#shared/agent-definition.js";
import type { InternalInstructionsDefinition } from "#shared/instructions-definition.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type {
  MarkdownSourceRef,
  ModuleSourceRef,
  SkillPackageSourceRef,
} from "#shared/source-ref.js";

export const COMPILED_AGENT_MANIFEST_KIND = "eve-agent-compiled-manifest";
export const ROOT_COMPILED_AGENT_NODE_ID = "__root__";
export const COMPILED_AGENT_MANIFEST_VERSION = 57;

export type CompiledChannelDefinition = Readonly<z.infer<typeof compiledChannelDefinitionSchema>>;
export type CompiledChannelPreflightDefinition = Readonly<
  z.infer<typeof compiledChannelPreflightDefinitionSchema>
>;
export type CompiledShadowedChannelRoute = Readonly<
  z.infer<typeof compiledShadowedChannelRouteSchema>
>;
export type CompiledChannelRoutePlan = Readonly<z.infer<typeof compiledChannelRoutePlanSchema>>;

export type CompiledRuntimeModelReference = InternalAgentModelDefinition & {
  routing: ModelRouting;
};
export type CompiledDynamicModelDefinition = ModuleSourceRef;
export type CompiledAgentBuildDefinition = AgentBuildDefinition;
export type CompiledAgentCompactionDefinition = Omit<InternalAgentCompactionDefinition, "model"> & {
  model?: CompiledRuntimeModelReference;
};

type CompiledAgentDefinitionBase = Omit<InternalAgentDefinition, "model" | "compaction"> & {
  compaction?: CompiledAgentCompactionDefinition;
  source: ModuleSourceRef;
};

export type CompiledAgentDefinition = CompiledAgentDefinitionBase &
  (
    | { readonly model: CompiledRuntimeModelReference; readonly dynamicModel?: never }
    | { readonly model?: never; readonly dynamicModel: CompiledDynamicModelDefinition }
  );

export type CompiledInstructionsDefinition = InternalInstructionsDefinition &
  (
    | (Omit<MarkdownSourceRef<undefined>, "definition"> & { readonly owner: AgentSourceOwner })
    | Omit<ModuleSourceRef, "exportName">
  );

export type CompiledSkillDefinition = NamedSkillDefinition &
  (
    | (Omit<MarkdownSourceRef<undefined>, "definition"> & { readonly owner: AgentSourceOwner })
    | ModuleSourceRef
    | (SkillPackageSourceRef & { readonly owner: AgentSourceOwner })
  );

export type CompiledScheduleDefinition = z.infer<typeof compiledScheduleDefinitionSchema>;
export type CompiledScheduleCollectionDefinition = z.infer<
  typeof compiledScheduleCollectionDefinitionSchema
>;
export type CompiledSandboxDefinition = z.infer<typeof compiledSandboxDefinitionSchema>;
type CompiledSandboxWorkspace = z.infer<typeof compiledSandboxWorkspaceSchema>;
export type CompiledWorkspaceResourceRoot = z.infer<typeof compiledWorkspaceResourceRootSchema>;
export type CompiledConnectionDefinition = z.infer<typeof compiledConnectionDefinitionSchema>;
export type CompiledToolDefinition = Readonly<z.infer<typeof compiledToolDefinitionSchema>>;
export type CompiledDefinition = Readonly<z.infer<typeof compiledDefinitionSchema>>;
export type CompiledDefinitionKind = CompiledDefinition["kind"];
export type CompiledExtensionMount = Readonly<z.infer<typeof compiledExtensionMountSchema>>;
export type CompiledDynamicSubagentDefinition = Readonly<ModuleSourceRef>;
export type CompiledRemoteAgentNode = Readonly<z.infer<typeof compiledRemoteAgentNodeSchema>>;
export type CompiledAgentResources = z.infer<typeof compiledAgentResourcesSchema>;
export type CompiledAgentNodeManifest = z.infer<typeof compiledAgentNodeManifestSchema>;
export type CompiledSubagentNode = Readonly<
  Pick<
    CompiledRemoteAgentNode,
    | "backing"
    | "entryPath"
    | "exportName"
    | "logicalPath"
    | "name"
    | "nodeId"
    | "owner"
    | "parentNodeId"
    | "rootPath"
    | "sourceId"
    | "sourceKind"
  > &
    (
      | { agent: CompiledAgentNodeManifest; configResolver?: never; description: string }
      | {
          agent: CompiledAgentResources;
          configResolver: CompiledDynamicSubagentDefinition;
          description?: never;
        }
    )
>;
export type CompiledAgentManifest = z.infer<typeof compiledAgentManifestSchema>;

export function compiledOf(
  node: { readonly definitions: readonly CompiledDefinition[] },
  kind: CompiledDefinitionKind,
): readonly CompiledDefinition[] {
  return node.definitions.filter((definition) => definition.kind === kind);
}

export interface CreateCompiledAgentResourcesInput {
  readonly agentRoot: string;
  readonly appRoot: string;
  readonly bindings: Readonly<Record<string, CompiledModuleBinding>>;
  readonly channelRoutes: CompiledChannelRoutePlan;
  readonly connections?: readonly CompiledConnectionDefinition[];
  readonly definitions?: readonly CompiledDefinition[];
  readonly diagnosticsSummary?: DiscoverDiagnosticsSummary;
  readonly sourceComposition: AgentSourceComposition;
  readonly extensionMounts?: readonly CompiledExtensionMount[];
  readonly remoteAgents?: readonly CompiledRemoteAgentNode[];
  readonly sandbox: CompiledSandboxDefinition;
  readonly sandboxWorkspaces?: readonly CompiledSandboxWorkspace[];
  readonly schedules?: readonly CompiledScheduleDefinition[];
  readonly scheduleCollections?: readonly CompiledScheduleCollectionDefinition[];
  readonly skills?: readonly CompiledSkillDefinition[];
  readonly instructions?: readonly CompiledInstructionsDefinition[];
  readonly tools?: readonly CompiledToolDefinition[];
  readonly workspaceResourceRoot?: CompiledWorkspaceResourceRoot;
}

export function createCompiledAgentResources(
  input: CreateCompiledAgentResourcesInput,
): CompiledAgentResources {
  return {
    agentRoot: input.agentRoot,
    appRoot: input.appRoot,
    bindings: { ...input.bindings },
    channelRoutes: {
      effective: [...input.channelRoutes.effective],
      preflight: [...input.channelRoutes.preflight],
      shadowed: [...input.channelRoutes.shadowed],
    },
    connections: [...(input.connections ?? [])],
    definitions: [...(input.definitions ?? [])],
    diagnosticsSummary: input.diagnosticsSummary ?? { errors: 0, warnings: 0 },
    extensionMounts: [...(input.extensionMounts ?? [])],
    instructions: [...(input.instructions ?? [])],
    remoteAgents: [...(input.remoteAgents ?? [])],
    sandbox: input.sandbox,
    sandboxWorkspaces: [...(input.sandboxWorkspaces ?? [])],
    scheduleCollections: [...(input.scheduleCollections ?? [])],
    schedules: [...(input.schedules ?? [])],
    skills: [...(input.skills ?? [])],
    sourceComposition: { entries: [...input.sourceComposition.entries] },
    tools: [...(input.tools ?? [])],
    workspaceResourceRoot: input.workspaceResourceRoot ?? {
      logicalPath: "",
      rootEntries: deriveResourceRootEntries(input.sandboxWorkspaces ?? []),
    },
  };
}

export function createCompiledAgentNodeManifest(
  input: CreateCompiledAgentResourcesInput & { readonly config: CompiledAgentDefinition },
): CompiledAgentNodeManifest {
  const manifest = {
    ...createCompiledAgentResources(input),
    config: structuredClone(input.config),
  };
  validateCompiledAgentResources(manifest, { allowUnknownResourceWinners: true });
  return manifest;
}

export const deriveResourceRootEntries = (
  sandboxWorkspaces: readonly CompiledSandboxWorkspace[],
): readonly string[] =>
  [...new Set(sandboxWorkspaces.flatMap((w) => w.rootEntries))].sort((a, b) => a.localeCompare(b));

export const createCompiledSubagentNodeId = (parentNodeId: string, sourceId: string): string =>
  parentNodeId === ROOT_COMPILED_AGENT_NODE_ID ? sourceId : `${parentNodeId}::${sourceId}`;

export function createCompiledAgentManifest(
  input: CreateCompiledAgentResourcesInput & {
    readonly config: CompiledAgentDefinition;
    readonly subagents?: readonly CompiledSubagentNode[];
  },
): CompiledAgentManifest {
  const manifest: CompiledAgentManifest = {
    ...createCompiledAgentNodeManifest(input),
    extensionMounts: [...(input.extensionMounts ?? [])],
    kind: COMPILED_AGENT_MANIFEST_KIND,
    subagents: [...(input.subagents ?? [])],
    version: COMPILED_AGENT_MANIFEST_VERSION,
  };
  validateCompiledAgentManifest(manifest);
  return manifest;
}
