import { join } from "node:path";

import { createCompiledChannelRoutePlan } from "#compiler/channel-route-plan.js";
import {
  prepareDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import {
  projectDiscoverDiagnostic,
  summarizeCompilerDiagnostics,
  type CompilerDiagnostic,
} from "#compiler/diagnostics.js";
import {
  compileExtensionMounts,
  createExtensionCompileMounts,
} from "#compiler/extension-mounts.js";
import {
  createCompiledBindingNamespaceLoader,
  resolveExtensionBindingMountId,
} from "#compiler/load-binding-namespace.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { workspaceSubagentName } from "#definitions/authoring/workspace-agent.js";
import { findEveProjectContext } from "#internal/project-context.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import {
  listApplicationModulePaths,
  projectAgentSources,
  projectSelectedSources,
} from "#compiler/project-sources.js";
import { composeAgentModuleCandidates } from "#compiler/source-graph.js";
import {
  assembleNodeConfig,
  assertRootOnlyWorkflowConfig,
  BuildManifestError,
  buildStaticNodeSlots,
  collectScanBindings,
  collectStaticNodeSlots,
  createCompileMetadata,
  createLocalSubagentMetadata,
  createRemoteAgentMetadataIfRemote,
  createSingleSubagentBinding,
  emitStaticManifestArtifacts,
  extractSandboxProviderName,
  mapChannelRouteDescriptors,
  type BuildManifestResult,
  type CompilerArtifactLocations,
  type ParentScanScope,
  type StaticNodeSlotMap,
} from "#compiler/static-agent-entry.js";
import {
  materializeWorkspaceResources,
  type MaterializableNodeSkill,
} from "#compiler/workspace-resources.js";
import { discoverAgent } from "#discover/discover-agent.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { resolveDiscoveryProject } from "#discover/project.js";
import { createDiskProjectSource, type ProjectSource } from "#discover/project-source.js";
import { resolveRuntimeCompilerArtifactPaths } from "#execution/session/runtime-artifacts-source.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import { stampScheduleCollectionSource } from "#shared/schedule-collection-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import {
  createCompiledSubagentNodeId,
  deriveResourceRootEntries,
  disabledToolNames,
  type ExtensionMountMetadata,
  type HostBuildMetadata,
  type HostNodeMetadata,
  type HostSubagentMetadata,
} from "#shared/host-metadata.js";

export {
  BuildManifestError,
  createCompileMetadata,
  type BuildManifestResult,
  type CompilerArtifactLocations,
};

export async function buildStaticManifest(
  input: {
    readonly developmentExtensions?: DevelopmentExtensionSelection;
    readonly source?: ProjectSource;
    readonly startPath?: string;
    readonly writeToDisk?: boolean;
  } = {},
): Promise<BuildManifestResult> {
  return (await runBuildManifest(input, BuildManifestError.fromDurableArtifacts)).result;
}

export async function buildStaticManifestInWorkspace(input: {
  readonly artifactLocations: CompilerArtifactLocations;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly startPath: string;
  readonly writeToDisk?: boolean;
}): Promise<{ readonly moduleGraph: AuthoredModuleGraph; readonly result: BuildManifestResult }> {
  return await runBuildManifest(input, BuildManifestError.fromTransientArtifacts);
}

async function runBuildManifest(
  input: {
    readonly artifactLocations?: CompilerArtifactLocations;
    readonly developmentExtensions?: DevelopmentExtensionSelection;
    readonly source?: ProjectSource;
    readonly startPath?: string;
    readonly writeToDisk?: boolean;
  },
  createError: (result: BuildManifestResult) => BuildManifestError,
): Promise<{ readonly moduleGraph: AuthoredModuleGraph; readonly result: BuildManifestResult }> {
  const source = input.source ?? createDiskProjectSource();
  const project = await resolveDiscoveryProject(input.startPath, { source });
  const discovered = await discoverAgent({ ...project, source });
  const defaultRoot = join(project.appRoot, ".eve");
  const locs = input.artifactLocations ?? { publishedRoot: defaultRoot, writeRoot: defaultRoot };
  const paths = resolveRuntimeCompilerArtifactPaths(project.appRoot, locs.writeRoot);
  const publishedPaths = resolveRuntimeCompilerArtifactPaths(project.appRoot, locs.publishedRoot);
  const diagnostics: CompilerDiagnostic[] = discovered.diagnostics.map((d) =>
    projectDiscoverDiagnostic(d, ROOT_COMPILED_AGENT_NODE_ID),
  );
  const modelMetadata = await createCompiledRuntimeModelCatalogLoader(
    project.appRoot,
  ).loadModelMetadata();
  if (modelMetadata.fetchedAt === null) {
    diagnostics.push({
      code: "compile/model-metadata-unavailable",
      message: "The AI Gateway model catalog was unavailable, so this build has no model metadata.",
      severity: "warning",
      sources: [{ nodeId: ROOT_COMPILED_AGENT_NODE_ID, sourcePath: paths.modelMetadataPath }],
    });
  }
  const moduleGraph = createAuthoredModuleGraph(listApplicationModulePaths(discovered.manifest), {
    appRoot: project.appRoot,
  });
  const nodes: Record<string, HostNodeMetadata> = {};
  const nodeSlots: Record<string, StaticNodeSlotMap> = {};
  const staticResources: Record<string, unknown> = {};
  const skillsByNodeId = new Map<string, MaterializableNodeSkill[]>();
  const childConfigs = new Map<string, RuntimeAgentDefinition>();
  const subagents: HostSubagentMetadata[] = [];
  const allMounts: ExtensionMountMetadata[] = [];
  const allExternals = new Set<string>();

  const scanNode = async (
    rawManifest: AgentSourceManifest,
    nodeId: string,
    nodePath: string,
    isRoot: boolean,
    parent?: ParentScanScope,
  ): Promise<RuntimeAgentDefinition> => {
    const devExt =
      isRoot && input.developmentExtensions !== undefined
        ? await prepareDevelopmentExtensions({
            diagnostics,
            manifest: rawManifest,
            nodeId,
            selection: input.developmentExtensions,
          })
        : undefined;
    const manifest = devExt?.manifest ?? rawManifest;
    const projected = projectAgentSources({
      externalDependencies: [],
      ...(parent !== undefined && {
        ...(parent.extensionScope !== undefined && { extensionScope: parent.extensionScope }),
        layer: parent.owner.kind === "extension" ? "extension-package" : "application",
        ...(parent.mountId !== undefined && { mountId: parent.mountId }),
        owner: parent.owner,
      }),
      manifest,
      nodeId,
      nodePath,
    });
    const composed = composeAgentModuleCandidates([
      ...projected.candidates,
      ...(devExt?.candidates ?? []),
      ...createFrameworkModuleCandidates({ isRoot, nodeId }),
    ]);
    const selected = projectSelectedSources({
      candidates: composed.selected.values(),
      resources: projected.resources,
    });
    const { bindings, descriptorById } = collectScanBindings(composed.selected.values());
    const ownMounts = createExtensionCompileMounts(manifest, nodePath);
    const mounts = new Map([...(parent?.mounts ?? []), ...ownMounts.mounts]);
    const mountSourceIds = new Map([...(parent?.mountSourceIds ?? []), ...ownMounts.sourceIds]);
    const liveLoaders =
      devExt !== undefined || parent?.liveLoaders !== undefined
        ? new Map([...(parent?.liveLoaders ?? []), ...(devExt?.liveLoaders ?? [])])
        : undefined;
    const loadNamespace = createCompiledBindingNamespaceLoader({
      appRoot: project.appRoot,
      graph: moduleGraph,
      ...(liveLoaders !== undefined && { liveLoaders }),
      mounts,
      mountSourceId: (b) => mountSourceIds.get(resolveExtensionBindingMountId(b) ?? ""),
      resolveBinding: (id) => bindings[id] ?? parent?.bindings[id],
    });
    const extensionMounts = compileExtensionMounts(manifest, composed, nodePath);
    allMounts.push(...extensionMounts);
    extensionMounts.forEach((m) => m.externalDependencies.forEach((d) => allExternals.add(d)));

    const collected = await collectStaticNodeSlots({
      allExternals,
      bindings,
      loadNamespace,
      nodeId,
      selected,
      staticResources,
    });
    const subSlots: Record<
      string,
      | { readonly kind: "node"; readonly nodeId: string }
      | { readonly kind: "module"; readonly sourceId: string }
    > = {};
    const remoteAgents: HostNodeMetadata["remoteAgents"][number][] = [];
    for (const sub of projected.subagents) {
      const childId = createCompiledSubagentNodeId(nodeId, sub.source.sourceId);
      if (sub.source.entryPath !== sub.source.rootPath) {
        const b = createSingleSubagentBinding(sub);
        bindings[sub.source.sourceId] = b;
        const ns = await loadNamespace(sub.source.sourceId);
        collected.loaded.set(sub.source.sourceId, ns);
        subSlots[sub.source.subagentId] = { kind: "module", sourceId: sub.source.sourceId };
        let exportedValue = ns.default;
        const wsName = workspaceSubagentName(exportedValue);
        if (wsName !== undefined && isRemoteAgentDefinition(exportedValue)) {
          const workspaceContext = await findEveProjectContext(sub.source.rootPath);
          if (workspaceContext?.kind !== "workspace-member") {
            throw new Error(
              `Workspace subagent "${sub.source.logicalPath}" must be authored by an agent workspace member.`,
            );
          }
          const member = workspaceContext.workspace.members.find(
            (candidate) => candidate.name === wsName,
          );
          if (member === undefined) {
            throw new Error(
              `Workspace subagent "${sub.source.logicalPath}" targets unknown workspace member ${JSON.stringify(wsName)}.`,
            );
          }
          if (exportedValue.description.trim().length === 0) {
            const peerProject = await resolveDiscoveryProject(member.appRoot);
            const peer = await discoverAgent({
              agentRoot: peerProject.agentRoot,
              appRoot: peerProject.appRoot,
            });
            const configSource = peer.manifest.configModule;
            if (configSource === undefined) {
              throw new Error(
                `Workspace member ${JSON.stringify(wsName)} has no agent config module.`,
              );
            }
            const peerBinding = {
              backing: {
                externalDependencies: [],
                kind: "filesystem" as const,
                sourcePath: `${peerProject.agentRoot}/${configSource.logicalPath}`,
              },
              logicalPath: configSource.logicalPath,
              owner: { kind: "application" as const },
            };
            const peerNs = await createCompiledBindingNamespaceLoader({
              appRoot: peerProject.appRoot,
              bindings: { [configSource.sourceId]: peerBinding },
            })(configSource.sourceId);
            const peerDesc = (peerNs.default as { readonly description?: unknown } | undefined)
              ?.description;
            if (typeof peerDesc !== "string" || peerDesc.trim().length === 0) {
              throw new Error(
                `Workspace member ${JSON.stringify(wsName)} must define a non-empty description.`,
              );
            }
            exportedValue = { ...exportedValue, description: peerDesc };
          }
        }
        const remote = createRemoteAgentMetadataIfRemote({
          binding: b,
          childId,
          exportedValue,
          logicalPath: sub.source.logicalPath,
          owner: sub.owner,
          parentNodeId: nodeId,
          sourceId: sub.source.sourceId,
          subagentId: sub.source.subagentId,
        });
        if (remote !== undefined) remoteAgents.push(remote);
      } else {
        const childCfg = await scanNode(sub.source.manifest, childId, sub.nodePath, false, {
          bindings: { ...parent?.bindings, ...bindings },
          ...(sub.extensionScope !== undefined && { extensionScope: sub.extensionScope }),
          ...(liveLoaders !== undefined && { liveLoaders }),
          ...(sub.mountId !== undefined && { mountId: sub.mountId }),
          mounts,
          mountSourceIds,
          owner: sub.owner,
        });
        childConfigs.set(childId, childCfg);
        subSlots[sub.source.subagentId] = { kind: "node", nodeId: childId };
        subagents.push(
          createLocalSubagentMetadata({
            childId,
            description: childCfg.description,
            owner: sub.owner,
            parentNodeId: nodeId,
            source: sub.source,
          }),
        );
      }
    }

    const disabled = disabledToolNames(composed.composition);
    const workspaceRootEntries = deriveResourceRootEntries(manifest.sandboxWorkspaces);
    const slots = buildStaticNodeSlots({
      collected,
      disabled,
      fallbackName: manifest.agentId,
      subagents: subSlots,
      workspaceRootEntries,
    });
    const cfg = assembleNodeConfig(slots, collected.loaded, staticResources, childConfigs, nodeId);
    assertRootOnlyWorkflowConfig(cfg, isRoot, manifest.agentId);
    const sandboxProviderName = extractSandboxProviderName(cfg.sandbox);
    skillsByNodeId.set(nodeId, collected.nodeSkills);
    nodeSlots[nodeId] = slots;
    nodes[nodeId] = {
      agentRoot: manifest.agentRoot,
      appRoot: project.appRoot,
      bindings,
      channelRoutes: createCompiledChannelRoutePlan({
        bindings,
        channels: mapChannelRouteDescriptors({
          agentId: manifest.agentId,
          bindings,
          channelSlotSourceIds: collected.channels,
          channels: cfg.channels,
        }),
        diagnostics,
        nodeId,
        sources: descriptorById,
      }),
      extensionMounts,
      externalDependencies: [...allExternals],
      remoteAgents,
      ...(sandboxProviderName !== undefined && { sandboxProviderName }),
      sandboxWorkspaces: manifest.sandboxWorkspaces,
      sourceComposition: composed.composition,
      workspaceResourceRoot: { logicalPath: "", rootEntries: workspaceRootEntries },
    };
    return cfg;
  };

  const agentConfig = await scanNode(discovered.manifest, ROOT_COMPILED_AGENT_NODE_ID, "", true);
  const rootAgentName = agentConfig.name ?? discovered.manifest.agentId;
  if (agentConfig.schedules !== undefined) {
    for (const [collection, def] of Object.entries(agentConfig.schedules)) {
      if (def !== null && typeof def === "object") {
        stampScheduleCollectionSource(def, {
          application: rootAgentName,
          collection,
          logicalPath: `schedules/${collection}.ts`,
          sourceId: `schedules/${collection}.ts`,
        });
      }
    }
  }
  const wf = agentConfig.experimental?.workflow;
  let hostMetadata: HostBuildMetadata = {
    agentName: agentConfig.name ?? discovered.manifest.agentId,
    agentRoot: discovered.manifest.agentRoot,
    appRoot: project.appRoot,
    diagnosticsSummary: summarizeCompilerDiagnostics(diagnostics),
    extensionMounts: allMounts,
    externalDependencies: [...allExternals],
    nodes,
    subagents,
    ...(wf?.vm !== undefined && { workflowVm: wf.vm }),
    ...(wf?.world !== undefined && { workflowWorld: wf.world }),
  };
  if (
    input.writeToDisk !== false ||
    Object.values(nodes).some((n) => n.workspaceResourceRoot.rootEntries.length > 0) ||
    [...skillsByNodeId.values()].some((l) => l.some((s) => s.sourceKind === "skill-package"))
  ) {
    hostMetadata = await materializeWorkspaceResources({
      compileDirectoryPath: paths.compileDirectoryPath,
      hostMetadata,
      skillsByNodeId,
    });
  }
  const metadata = await emitStaticManifestArtifacts({
    appRoot: project.appRoot,
    diagnostics,
    hostMetadata,
    manifest: discovered.manifest,
    modelMetadata,
    nodeSlots,
    paths,
    publishedPaths,
    staticResources,
    writeToDisk: input.writeToDisk !== false,
  });
  const result: BuildManifestResult = {
    agentConfig,
    diagnostics,
    hostMetadata,
    metadata,
    modelMetadata,
    nodeSlots,
    paths,
    project,
    staticResources,
  };
  if (diagnostics.some((d) => d.severity === "error")) throw createError(result);
  return { moduleGraph, result };
}
