import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix, relative, resolve } from "node:path";

import type { AgentSpec } from "#compiler/agent-graph/spec.js";
import { createCompiledChannelRoutePlan } from "#compiler/channel-route-plan.js";
import {
  noDevelopmentExtensions,
  prepareDevelopmentExtensions,
  requiresExtensionIsolation,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import { summarizeCompilerDiagnostics, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import {
  bindingMountId,
  createCompiledSubagentNodeId,
  deriveResourceRootEntries,
  disabledToolNames,
  type ChannelRoutePlan,
  type ExtensionMountMetadata,
  type HostBuildMetadata,
  type HostNodeMetadata,
  type HostRemoteAgentMetadata,
  type HostSubagentMetadata,
  type SandboxWorkspaceSource,
} from "#compiler/host-metadata.js";
import type {
  CompiledBindingNamespaceLoader,
  ExtensionCompileMount,
} from "#compiler/load-binding-namespace.js";
import {
  createCompiledRuntimeModelCatalogLoader,
  type CompiledRuntimeModelCatalogLoader,
} from "#compiler/model-catalog.js";
import {
  markConfigRuntimeEntries,
  NodeModuleEvaluationContext,
} from "#compiler/module-lifecycle.js";
import {
  assertRemoteAgentDefinitionHasNoLocalPackageEntries,
  normalizeSubagentConfig,
} from "#compiler/normalize-subagent.js";
import {
  listApplicationModulePaths,
  projectAgentSources,
  projectSelectedSources,
  type ProjectedAgentSources,
  type ProjectedSource,
} from "#compiler/project-sources.js";
import { resolveWorkspaceSubagentDefinition } from "#compiler/resolve-workspace-subagent.js";
import {
  canonicalSourceSlot,
  composeAgentModuleCandidates,
  createAgentModuleBinding,
  describeAgentSourceCandidate,
  disableComposedCandidate,
  extensionMountId,
  isAgentModuleCandidate,
  type AgentModuleBinding,
  type AgentModuleCandidate,
  type AgentSourceBacking,
  type AgentSourceCandidate,
  type AgentSourceLayer,
  type AgentSourceOwner,
  type ComposedAgentModuleCandidates,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import { projectAgentSpec, type SpecExtraModule } from "#compiler/spec-projection.js";
import { mountRefNamespace } from "#discover/extensions.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { AgentSourceManifest, LocalSubagentSourceRef } from "#discover/manifest.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { pruneAuthoredModuleCache } from "#internal/authored-module-cache.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import {
  getAuthoredModuleExport,
  materializeAuthoredModuleExport,
} from "#internal/authored-module.js";
import { classifyModelRouting } from "#internal/classify-model-routing.js";
import { isInProcessCompile, runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import { isMockModel } from "#internal/mock-model-identity.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { formatLanguageModelGatewayId, isRuntimeLanguageModel } from "#internal/runtime-model.js";
import { isDefinedModel } from "#models/definition.js";
import { isDefinedAgent } from "#definitions/authoring/agent.js";
import { workspaceSubagentName } from "#definitions/authoring/workspace-agent.js";
import { bindLiveRuntimeModelsToOwner } from "#runtime/agent/resolve-model.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  type RuntimeMemoryCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import {
  assembleRuntimeAgentNode,
  attachInheritedSandboxWorkspaceResources,
  collectResolvedChannels,
  ROOT_RUNTIME_AGENT_NODE_ID,
  type AgentGraph,
  type ResolvedAgentGraphBundle,
  type ResolvedRuntimeAgentNode,
} from "#runtime/graph.js";
import {
  deriveMemorySlot,
  ResolveAgentError,
  resolveAgentConfig,
  resolveDynamicSourceFromValue,
  resolveNodeFromModules,
  resolveRemoteAgentValue,
  setBundledNodeDescriptor,
  type StaticAgentConfigFacts,
  type StaticNodeResource,
} from "#runtime/resolve-resources.js";
import type {
  ResolvedAgentDefinition,
  ResolvedRuntimeDelegationNode,
  ResolvedRuntimeSubagentNode,
  ResolvedScheduleCollection,
} from "#runtime/types.js";
import {
  isDynamicModelDefinition,
  type AgentPromptCacheDefinition,
  type InternalAgentModelDefinition,
  type ModelRouting,
  type PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { isChatGptModelRouting } from "#shared/chatgpt-model.js";
import { toErrorMessage } from "#shared/errors.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export type { SpecExtraModule };

export interface BuildAgentGraphFromSourceOptions {
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly diagnostics?: CompilerDiagnostic[];
  readonly modelCatalog?: CompiledRuntimeModelCatalogLoader;
}

export interface BuiltSourceAgentGraph {
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly moduleGraph: AuthoredModuleGraph;
}

interface NodeCompileInput {
  readonly developmentExtensionCandidates?: readonly AgentModuleCandidate[];
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly inheritedExternalDependencies: readonly string[];
  readonly isRoot: boolean;
  readonly layer: AgentSourceLayer;
  readonly manifest: AgentSourceManifest;
  readonly mountId?: string;
  readonly nodeId: string;
  readonly nodePath: string;
  readonly owner: AgentSourceOwner;
}

interface ComposedNodeSourceGraph {
  composed: ComposedAgentModuleCandidates;
  readonly orderedCandidates: readonly AgentSourceCandidate[];
  readonly projected: ProjectedAgentSources;
  readonly sourcesBySourceId: ReadonlyMap<string, ProjectedSource>;
}

interface PhaseOneNodeSourceState {
  readonly evaluation: NodeModuleEvaluationContext;
  readonly graph: ComposedNodeSourceGraph;
  readonly selectedConfig: {
    readonly binding: AgentModuleBinding;
    readonly candidate: AgentModuleCandidate;
    readonly definition: unknown;
    readonly source: ModuleSourceRef;
  };
}

interface FinalizedNodeSourceState extends ComposedNodeSourceGraph {
  readonly bindings: Record<string, AgentModuleBinding>;
  readonly evaluation: NodeModuleEvaluationContext;
}

const SANDBOX_SELECTOR = Symbol.for("eve.sandbox-selector");

export async function loadModuleBackedDefinition(input: {
  readonly binding: AgentModuleBinding;
  readonly displayPath?: string;
  readonly kind: string;
  readonly loadNamespace: CompiledBindingNamespaceLoader;
  readonly source: ModuleSourceRef;
}): Promise<unknown> {
  if (input.binding.logicalPath !== input.source.logicalPath) {
    throw new Error(
      `Compiled binding "${input.source.sourceId}" targets "${input.binding.logicalPath}", not "${input.source.logicalPath}".`,
    );
  }
  const ns = await input.loadNamespace(input.source.sourceId);
  const exportValue = getAuthoredModuleExport(ns, input.source);
  if (
    input.kind === "sandbox" &&
    typeof exportValue === "function" &&
    Reflect.get(exportValue, SANDBOX_SELECTOR) === true
  ) {
    return exportValue;
  }
  try {
    return await materializeAuthoredModuleExport(exportValue);
  } catch (error) {
    if (input.kind === "sandbox" && typeof exportValue === "function") {
      throw new Error(
        `Failed to execute the sandbox export "${input.source.exportName ?? "default"}" from "${input.displayPath ?? input.source.logicalPath}" as a zero-argument definition factory. Runtime selectors must be passed to defineSandbox(...): ${toErrorMessage(error)}`,
      );
    }
    throw new Error(
      `Failed to execute the ${input.kind} export "${input.source.exportName ?? "default"}" from "${input.displayPath ?? input.source.logicalPath}": ${toErrorMessage(error)}`,
    );
  }
}

export function createPrewarmedAgentGraph(input: {
  readonly appRoot: string;
  readonly channelRoutes?: ChannelRoutePlan;
  readonly compiledArtifactsSource: RuntimeMemoryCompiledArtifactsSource;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id: string;
  readonly modelMetadata: ModelMetadata;
  readonly moduleGraph?: AuthoredModuleGraph;
  readonly resolvedGraph: ResolvedAgentGraphBundle;
}): AgentGraph {
  let preparedArtifacts: SandboxPreparedArtifactsManifest | null = null;
  let prewarmPromise: Promise<void> | undefined;
  const hostMetadata = input.hostMetadata;
  const channelRoutes =
    input.channelRoutes ?? hostMetadata?.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.channelRoutes;
  const graph: AgentGraph = {
    adapterRegistry: createRuntimeAdapterRegistry({
      channels: collectResolvedChannels(input.resolvedGraph),
    }),
    appRoot: input.appRoot,
    ...(channelRoutes !== undefined && { channelRoutes }),
    compiledArtifactsSource: input.compiledArtifactsSource,
    ...(hostMetadata !== undefined && {
      extensionMounts: hostMetadata.extensionMounts,
      hostMetadata,
    }),
    id: input.id,
    modelMetadata: async () => input.modelMetadata,
    nodesByNodeId: input.resolvedGraph.nodesByNodeId,
    prepareSandboxes: () => {
      prewarmPromise ??= import("#sandbox/runtime/prewarm.js")
        .then(({ prewarmAppSandboxes }) =>
          prewarmAppSandboxes({
            appRoot: input.appRoot,
            compiledArtifactsSource: input.compiledArtifactsSource,
            loadAgentGraph: async () => input.resolvedGraph,
            moduleGraph: input.moduleGraph,
            preparedArtifactStore: {
              async write({ entries }) {
                const manifest = createSandboxPreparedArtifactsManifest(entries);
                preparedArtifacts = manifest;
                input.compiledArtifactsSource.sandboxPreparedArtifacts = manifest;
              },
            },
          }),
        )
        .catch((error: unknown) => {
          prewarmPromise = undefined;
          throw error;
        });
      return prewarmPromise;
    },
    root: input.resolvedGraph.root,
    sandboxPreparedArtifacts: () =>
      input.compiledArtifactsSource.sandboxPreparedArtifacts ?? preparedArtifacts,
  };
  const liveModelIds: string[] = [];
  for (const node of input.resolvedGraph.nodesByNodeId.values()) {
    const model = node.turnAgent.model;
    if (model !== undefined && "liveModelId" in model && model.liveModelId !== undefined) {
      liveModelIds.push(model.liveModelId);
    }
    const compModel = node.agent.config?.compaction?.model as { liveModelId?: string } | undefined;
    if (compModel?.liveModelId !== undefined) liveModelIds.push(compModel.liveModelId);
  }
  bindLiveRuntimeModelsToOwner(input.resolvedGraph.nodesByNodeId, liveModelIds);
  return graph;
}

export async function buildAgentGraphFromSource(
  manifest: AgentSourceManifest,
  options: BuildAgentGraphFromSourceOptions = {},
): Promise<BuiltSourceAgentGraph> {
  const diagnostics = options.diagnostics ?? [];
  const devExt = await prepareDevelopmentExtensions({
    diagnostics,
    manifest,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    selection: options.developmentExtensions ?? noDevelopmentExtensions(),
  });
  const moduleGraph = createAuthoredModuleGraph(listApplicationModulePaths(devExt.manifest), {
    appRoot: manifest.appRoot,
  });
  const builder = new AgentGraphBuilder(
    options.modelCatalog ?? createCompiledRuntimeModelCatalogLoader(manifest.appRoot),
    diagnostics,
    moduleGraph,
    devExt.liveLoaders,
  );
  const { graph, hostMetadata } = await builder.buildRoot(devExt.manifest, devExt.candidates);
  void pruneAuthoredModuleCache();
  moduleGraph.warnIfBundledPerModule();
  return { graph, hostMetadata, moduleGraph };
}

export async function buildAgentGraph(
  spec: AgentSpec,
  options: {
    readonly agentRoot?: string;
    readonly diagnostics?: CompilerDiagnostic[];
    readonly extraModules?: readonly SpecExtraModule[];
    readonly modelCatalog?: CompiledRuntimeModelCatalogLoader;
    readonly revision?: string;
    readonly sourcePrefix?: string;
  } = {},
): Promise<AgentGraph> {
  const appRoot = resolve(spec.appRoot ?? process.cwd());
  const modelCatalog = options.modelCatalog ?? createCompiledRuntimeModelCatalogLoader(appRoot);
  const [{ graph: resolvedGraph, hostMetadata }, modelMetadata] = await Promise.all([
    runWithInProcessCompile(async () => {
      const diagnostics = options.diagnostics ?? [];
      const projected = await projectAgentSpec(spec, {
        agentRoot: options.agentRoot ?? `${appRoot}/agent`,
        appRoot,
        diagnostics,
        extraModules: options.extraModules,
        revision: options.revision ?? `spec:${randomUUID()}`,
        sourcePrefix: options.sourcePrefix,
      });
      const builder = new AgentGraphBuilder(
        modelCatalog,
        diagnostics,
        undefined,
        new Map(),
        projected.projectedByNode,
        projected.liveLoadersByNode,
      );
      return await builder.buildRoot(projected.rootManifest);
    }),
    modelCatalog.loadModelMetadata(),
  ]);
  const graphId = `agent-graph:${randomUUID()}`;
  const compiledArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
    appRoot,
    graph: resolvedGraph,
    hostMetadata,
    id: graphId,
    metadata: null,
    modelMetadata,
  });
  return createPrewarmedAgentGraph({
    appRoot,
    compiledArtifactsSource,
    hostMetadata,
    id: graphId,
    modelMetadata,
    resolvedGraph,
  });
}

class AgentGraphBuilder {
  private readonly evaluationsByNode = new Map<string, NodeModuleEvaluationContext>();
  private readonly mounts = new Map<string, ExtensionCompileMount>();
  private readonly nodesByNodeId = new Map<string, ResolvedRuntimeAgentNode>();
  private readonly hostNodes: Record<string, HostNodeMetadata> = {};
  private readonly subagents: HostSubagentMetadata[] = [];
  private readonly parentByChild = new Map<string, string>();
  private readonly resolveDeferredRemoteUrls: (() => Promise<void>)[] = [];

  private readonly modelCatalog: CompiledRuntimeModelCatalogLoader;
  private readonly diagnostics: CompilerDiagnostic[];
  private readonly moduleGraph: AuthoredModuleGraph | undefined;
  private readonly liveLoaders: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>;
  private readonly projectedByNode: ReadonlyMap<string, ProjectedAgentSources> | undefined;
  private readonly liveLoadersByNode:
    | ReadonlyMap<string, ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>>
    | undefined;
  private readonly evaluationId: string;

  constructor(
    modelCatalog: CompiledRuntimeModelCatalogLoader,
    diagnostics: CompilerDiagnostic[],
    moduleGraph: AuthoredModuleGraph | undefined,
    liveLoaders: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>,
    projectedByNode?: ReadonlyMap<string, ProjectedAgentSources>,
    liveLoadersByNode?: ReadonlyMap<
      string,
      ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>
    >,
    evaluationId: string = randomUUID(),
  ) {
    this.modelCatalog = modelCatalog;
    this.diagnostics = diagnostics;
    this.moduleGraph = moduleGraph;
    this.liveLoaders = liveLoaders;
    this.projectedByNode = projectedByNode;
    this.liveLoadersByNode = liveLoadersByNode;
    this.evaluationId = evaluationId;
  }

  async buildRoot(
    manifest: AgentSourceManifest,
    developmentExtensionCandidates?: readonly AgentModuleCandidate[],
  ): Promise<{
    readonly graph: ResolvedAgentGraphBundle;
    readonly hostMetadata: HostBuildMetadata;
  }> {
    const rootInput: NodeCompileInput = {
      ...(developmentExtensionCandidates !== undefined && { developmentExtensionCandidates }),
      inheritedExternalDependencies: [],
      isRoot: true,
      layer: "application",
      manifest,
      nodeId: ROOT_COMPILED_AGENT_NODE_ID,
      nodePath: "",
      owner: { kind: "application" },
    };
    const rootPhaseOne = await this.prepareNode(rootInput);
    const root = await this.buildLocalNode(
      rootInput,
      rootPhaseOne,
      rootPhaseOne.selectedConfig.definition,
    );
    const diagnosticsSummary = summarizeCompilerDiagnostics(this.diagnostics);
    for (const node of this.nodesByNodeId.values()) {
      (
        node.agent.metadata as { diagnosticsSummary: typeof diagnosticsSummary }
      ).diagnosticsSummary = { ...diagnosticsSummary };
    }
    attachInheritedSandboxWorkspaceResources({
      nodesByNodeId: this.nodesByNodeId,
      parentNodeIdByChildNodeId: this.parentByChild,
      toNodeId: (id) => (id === ROOT_COMPILED_AGENT_NODE_ID ? ROOT_RUNTIME_AGENT_NODE_ID : id),
      wrapError: (message, nodeId) => new ResolveAgentError(message, { nodeId }),
    });
    const allHostNodes = Object.values(this.hostNodes);
    const hostMetadata: HostBuildMetadata = {
      agentName: root.agent.config!.name,
      agentRoot: manifest.agentRoot,
      appRoot: manifest.appRoot,
      diagnosticsSummary,
      extensionMounts: allHostNodes.flatMap((n) => n.extensionMounts),
      externalDependencies: mergeExternalDependencies(
        ...allHostNodes.map((n) => n.externalDependencies),
      ),
      nodes: this.hostNodes,
      subagents: this.subagents,
      ...(root.agent.config?.experimental?.workflow?.world !== undefined && {
        workflowWorld: root.agent.config.experimental.workflow.world,
      }),
    };
    if (!requiresExtensionIsolation(hostMetadata)) {
      for (const resolveUrl of this.resolveDeferredRemoteUrls) await resolveUrl();
    }
    return { graph: { nodesByNodeId: this.nodesByNodeId, root }, hostMetadata };
  }

  private async finishLocalNode(
    input: NodeCompileInput,
    state: FinalizedNodeSourceState,
    externalDependencies: readonly string[],
    config?: ResolvedAgentDefinition,
    configFacts?: StaticAgentConfigFacts,
    subagentMeta?: { readonly agentId: string; readonly sourceId: string },
  ): Promise<ResolvedRuntimeAgentNode> {
    const compiled = await this.compileNodeResources(input, state, config);
    const children = await this.compileChildren(input, state, externalDependencies);
    const bindings = state.evaluation.finalizeBindings();
    const { agent } = compiled;
    const node = await assembleRuntimeAgentNode({
      agent,
      agentId: subagentMeta?.agentId,
      disabledToolNames: disabledToolNames(state.composed.composition),
      nodeId: input.nodeId,
      sourceId: subagentMeta?.sourceId,
      subagents: children.delegations,
    });
    setBundledNodeDescriptor(node, {
      ...(configFacts !== undefined && { config: configFacts }),
      resources: compiled.bundledResources,
    });
    this.nodesByNodeId.set(input.nodeId, node);
    this.hostNodes[input.nodeId] = {
      agentRoot: input.manifest.agentRoot,
      appRoot: input.manifest.appRoot,
      bindings,
      channelRoutes: compiled.channelRoutes,
      extensionMounts: compiled.extensionMounts,
      externalDependencies,
      ...(config?.modelRouting !== undefined && { modelRouting: config.modelRouting }),
      remoteAgents: children.remoteAgentMeta,
      ...(agent.sandbox.providerName !== undefined && {
        sandboxProviderName: agent.sandbox.providerName,
      }),
      sandboxWorkspaces: compiled.sandboxWorkspaces,
      sourceComposition: state.composed.composition,
      workspaceResourceRoot: agent.workspaceResourceRoot,
    };
    return node;
  }

  private async buildLocalNode(
    input: NodeCompileInput,
    phaseOne: PhaseOneNodeSourceState,
    configDefinition: unknown,
    subagentMeta?: { readonly agentId: string; readonly sourceId: string },
  ): Promise<ResolvedRuntimeAgentNode> {
    let { config, facts } = await compileAgentConfig(input.manifest, this.modelCatalog, {
      binding: phaseOne.selectedConfig.binding,
      definition: configDefinition,
      source: phaseOne.selectedConfig.source,
    });
    if (!input.isRoot && config.experimental?.workflow?.world !== undefined) {
      throw new Error(
        `Workflow world configuration is only supported on the root agent config. Remove "experimental.workflow.world" from "${input.manifest.agentId}".`,
      );
    }
    applyToolPolicies(phaseOne, config);
    const externalDependencies = mergeExternalDependencies(
      input.inheritedExternalDependencies,
      config.build?.externalDependencies,
      input.manifest.resolvedExtensions.flatMap((m) => m.externalDependencies),
    );
    if (externalDependencies.length > 0) {
      const build = { ...config.build, externalDependencies };
      config = { ...config, build };
      facts = { ...facts, build };
    }
    const state = finalizeNodeSourceState(phaseOne, externalDependencies);
    markConfigRuntimeEntries(config, state.evaluation);
    return await this.finishLocalNode(
      input,
      state,
      externalDependencies,
      config,
      facts,
      subagentMeta,
    );
  }

  private async compileChildren(
    input: NodeCompileInput,
    state: FinalizedNodeSourceState,
    inheritedExternalDependencies: readonly string[],
  ): Promise<{
    readonly delegations: readonly ResolvedRuntimeDelegationNode[];
    readonly remoteAgentMeta: readonly HostRemoteAgentMetadata[];
  }> {
    const delegations: ResolvedRuntimeDelegationNode[] = [];
    const remoteAgentMeta: HostRemoteAgentMetadata[] = [];
    const selectedIds = collectSelectedSourceIds(state.composed);
    for (const projected of state.projected.subagents.filter((s) =>
      selectedIds.has(s.candidate.sourceId),
    )) {
      const { source } = projected;
      const nodeId = createCompiledSubagentNodeId(input.nodeId, source.sourceId);
      const childInput: NodeCompileInput = {
        extensionScope: projected.extensionScope ?? input.extensionScope,
        inheritedExternalDependencies,
        isRoot: false,
        layer: projected.candidate.layer,
        manifest: source.manifest,
        mountId: projected.mountId,
        nodeId,
        nodePath: projected.nodePath,
        owner: projected.owner,
      };
      const phaseOne = await this.prepareNode(childInput);
      const normalized = normalizeSubagentConfig(
        phaseOne.selectedConfig.definition,
        `Expected the subagent config export "${phaseOne.selectedConfig.source.exportName ?? "default"}" from "${source.entryPath}" to match the public eve shape.`,
      );
      if (normalized.kind === "remote") {
        const wsName = workspaceSubagentName(phaseOne.selectedConfig.definition);
        const remoteDefinition =
          wsName === undefined
            ? normalized
            : await resolveWorkspaceSubagentDefinition({
                definition: normalized,
                name: wsName,
                source,
              });
        assertRemoteAgentDefinitionHasNoLocalPackageEntries(source);
        const configSourceId = phaseOne.selectedConfig.source.sourceId;
        phaseOne.evaluation.setBindings({ [configSourceId]: phaseOne.selectedConfig.binding });
        phaseOne.evaluation.requireRuntimeEntry(configSourceId);
        const binding = phaseOne.evaluation.finalizeBindings()[configSourceId];
        if (binding === undefined) {
          throw new Error(`Remote subagent "${nodeId}" has no finalized config binding.`);
        }
        const parentEvaluation = this.evaluationsByNode.get(input.nodeId);
        state.bindings[source.sourceId] = phaseOne.selectedConfig.binding;
        parentEvaluation?.setBindings(state.bindings);
        parentEvaluation?.markCompileLoad(source.sourceId);
        parentEvaluation?.requireRuntimeEntry(source.sourceId);
        const logicalPath =
          source.logicalPath.endsWith(".ts") || source.logicalPath.endsWith(".js")
            ? source.logicalPath
            : posix.join(source.logicalPath, "agent.ts");
        const remoteMeta: HostRemoteAgentMetadata = {
          binding: {
            backing: binding.backing,
            logicalPath,
            owner: projected.owner,
            usage: binding.usage,
          },
          description: remoteDefinition.description,
          ...(phaseOne.selectedConfig.source.exportName !== undefined && {
            exportName: phaseOne.selectedConfig.source.exportName,
          }),
          logicalPath,
          name: source.subagentId,
          nodeId,
          owner: projected.owner,
          parentNodeId: input.nodeId,
          path: remoteDefinition.path,
          sourceId: source.sourceId,
          sourceKind: "module",
          ...(remoteDefinition.tool !== undefined && { tool: remoteDefinition.tool }),
          ...(remoteDefinition.url !== undefined && { url: remoteDefinition.url }),
        };
        remoteAgentMeta.push(remoteMeta);
        const definition = phaseOne.selectedConfig.definition;
        const remote = await resolveRemoteAgentValue(remoteMeta, definition, {
          deferUrl: this.moduleGraph !== undefined,
        });
        if (remote.url === "" && isInProcessCompile()) {
          this.resolveDeferredRemoteUrls.push(async () => {
            const { url } = await resolveRemoteAgentValue(remoteMeta, definition);
            Object.assign(remote, { url });
          });
        }
        delegations.push(remote);
        continue;
      }

      this.parentByChild.set(nodeId, input.nodeId);
      const subBase = {
        entryPath: source.entryPath,
        logicalPath: source.logicalPath,
        name: source.subagentId,
        nodeId,
        owner: projected.owner,
        parentNodeId: input.nodeId,
        rootPath: source.rootPath,
        sourceId: source.sourceId,
        sourceKind: "module" as const,
      };
      if (normalized.kind === "local") {
        const subMetaIndex = this.subagents.length;
        this.subagents.push(subBase);
        const childNode = await this.buildLocalNode(childInput, phaseOne, normalized.definition, {
          agentId: source.subagentId,
          sourceId: source.sourceId,
        });
        const description = expectSubagentDescription(childNode.agent.config!, source);
        this.subagents[subMetaIndex] = { ...subBase, description };
        delegations.push({
          description,
          kind: "subagent",
          logicalPath: source.logicalPath,
          name: source.subagentId,
          nodeId,
          sourceId: source.sourceId,
          sourceKind: "module",
          ...(childNode.agent.config?.tool !== undefined && { tool: childNode.agent.config.tool }),
        } satisfies ResolvedRuntimeSubagentNode);
        continue;
      }

      const externalDependencies = mergeExternalDependencies(
        inheritedExternalDependencies,
        source.manifest.resolvedExtensions.flatMap((m) => m.externalDependencies),
      );
      const finalState = finalizeNodeSourceState(phaseOne, externalDependencies);
      finalState.evaluation.requireRuntimeEntry(phaseOne.selectedConfig.source.sourceId);
      const configResolverRef: ModuleSourceRef = {
        ...(phaseOne.selectedConfig.source.exportName !== undefined && {
          exportName: phaseOne.selectedConfig.source.exportName,
        }),
        logicalPath: phaseOne.selectedConfig.source.logicalPath,
        sourceId: phaseOne.selectedConfig.source.sourceId,
        sourceKind: "module",
      };
      this.subagents.push({ ...subBase, configResolver: configResolverRef });
      await this.finishLocalNode(
        childInput,
        finalState,
        externalDependencies,
        undefined,
        undefined,
        {
          agentId: source.subagentId,
          sourceId: source.sourceId,
        },
      );
      delegations.push({
        dynamic: {
          ...configResolverRef,
          ...resolveDynamicSourceFromValue(
            configResolverRef,
            phaseOne.selectedConfig.definition,
            "dynamic subagent",
          ),
        },
        kind: "subagent",
        logicalPath: source.logicalPath,
        name: source.subagentId,
        nodeId,
        sourceId: source.sourceId,
        sourceKind: "module",
      } satisfies ResolvedRuntimeSubagentNode);
    }
    return { delegations, remoteAgentMeta };
  }

  private async prepareNode(input: NodeCompileInput): Promise<PhaseOneNodeSourceState> {
    const projected =
      this.projectedByNode?.get(input.nodeId) ??
      projectAgentSources({
        extensionScope: input.extensionScope,
        externalDependencies: input.inheritedExternalDependencies,
        layer: input.layer,
        manifest: input.manifest,
        mountId: input.mountId,
        nodeId: input.nodeId,
        nodePath: input.nodePath,
        owner: input.owner,
      });
    const orderedCandidates: AgentSourceCandidate[] = [
      ...createFrameworkModuleCandidates({ isRoot: input.isRoot, nodeId: input.nodeId }),
      ...(input.developmentExtensionCandidates ?? []),
      ...projected.candidates,
    ];
    const composed = composeAgentModuleCandidates(orderedCandidates);
    const sources = projectSelectedSources({
      candidates: composed.selected.values(),
      resources: projected.resources,
    });
    const graph: ComposedNodeSourceGraph = {
      composed,
      orderedCandidates,
      projected,
      sourcesBySourceId: new Map(sources.map((e) => [e.candidate.sourceId, e])),
    };
    const { mounts, sourceIds } = createExtensionCompileMounts(input.manifest, input.nodePath);
    for (const [mountId, mount] of mounts) this.mounts.set(mountId, mount);
    const evaluation = new NodeModuleEvaluationContext(
      (binding) => sourceIds.get(bindingMountId(binding) ?? ""),
      this.mounts,
      this.evaluationId,
      input.manifest.appRoot,
      this.moduleGraph,
      this.liveLoadersByNode?.get(input.nodeId) ?? this.liveLoaders,
    );
    this.evaluationsByNode.set(input.nodeId, evaluation);
    evaluation.setBindings(
      Object.fromEntries(
        [...composed.selected.values()]
          .filter(isAgentModuleCandidate)
          .map((c) => [c.sourceId, createAgentModuleBinding(c)]),
      ),
    );
    const configCandidate = composed.selected.get("agent");
    if (configCandidate === undefined || !isAgentModuleCandidate(configCandidate)) {
      throw new Error("Every local agent node requires a selected module-backed agent.ts source.");
    }
    const configBinding = createAgentModuleBinding(configCandidate);
    const projectedConfig = graph.sourcesBySourceId.get(configCandidate.sourceId);
    if (projectedConfig?.source.sourceKind !== "module") {
      throw new Error(
        `Selected agent config source "${configCandidate.sourceId}" was not projected.`,
      );
    }
    return {
      evaluation,
      graph,
      selectedConfig: {
        binding: configBinding,
        candidate: configCandidate,
        definition: await loadModuleBackedDefinition({
          binding: configBinding,
          kind: "agent config",
          loadNamespace: evaluation.loadNamespace,
          source: projectedConfig.source,
        }),
        source: projectedConfig.source,
      },
    };
  }

  private async compileNodeResources(
    input: NodeCompileInput,
    state: FinalizedNodeSourceState,
    config?: ResolvedAgentDefinition,
  ) {
    const selectedSourceIds = collectSelectedSourceIds(state.composed);
    const candidateBySourceId = new Map(state.orderedCandidates.map((c) => [c.sourceId, c]));
    const resources: StaticNodeResource[] = [];
    for (const candidate of state.orderedCandidates) {
      if (!selectedSourceIds.has(candidate.sourceId)) continue;
      const entry = state.sourcesBySourceId.get(candidate.sourceId);
      if (entry === undefined || entry.kind === "config" || entry.kind === "extension") continue;
      resources.push({
        kind: entry.kind,
        owner: candidate.owner,
        source: entry.source,
      } as StaticNodeResource);
    }

    const sandboxWorkspaces: SandboxWorkspaceSource[] = input.manifest.sandboxWorkspaces.map(
      (w) => ({
        logicalPath: w.logicalPath,
        rootEntries: [...w.rootEntries],
        sourceId: w.sourceId,
        sourcePath: w.sourcePath,
      }),
    );
    const workspaceResourceRoot = {
      logicalPath: "",
      rootEntries: deriveResourceRootEntries(sandboxWorkspaces),
    };
    const { loadNamespace } = state.evaluation;
    const { agent, bundledResources, channelRoutes } = await resolveNodeFromModules(
      {
        agentId: input.manifest.agentId,
        agentRoot: input.manifest.agentRoot,
        appRoot: input.manifest.appRoot,
        diagnosticsSummary: summarizeCompilerDiagnostics(this.diagnostics),
        nodeId: input.nodeId,
        resources,
        subagentNames: state.projected.subagents
          .filter((s) => selectedSourceIds.has(s.candidate.sourceId))
          .map((s) => s.source.subagentId),
        workspaceResourceRoot,
      },
      {
        getDisabledTools: () => disabledToolNames(state.composed.composition),
        loadExport: (source, kind) =>
          loadModuleBackedDefinition({
            binding: state.bindings[source.sourceId]!,
            kind,
            loadNamespace,
            source,
          }),
        loadNamespace: (source) => loadNamespace(source.sourceId),
        onDisabledChannel: (sourceId) => {
          state.composed = disableComposedCandidate({
            candidate: candidateBySourceId.get(sourceId)!,
            composed: state.composed,
          });
          delete state.bindings[sourceId];
          selectedSourceIds.delete(sourceId);
        },
        onDisabledTool: (sourceId, toolName, pendingCollections) => {
          state.composed = disableComposedCandidate({
            allowUnmatched: canDisableToolWithoutSelectedSource(
              state,
              toolName,
              pendingCollections,
            ),
            candidate: candidateBySourceId.get(sourceId)!,
            composed: state.composed,
          });
          delete state.bindings[sourceId];
          selectedSourceIds.delete(sourceId);
        },
        onRequireRuntimeEntry: (sourceId) => state.evaluation.requireRuntimeEntry(sourceId),
        planChannelRoutes: (channels) =>
          createCompiledChannelRoutePlan({
            bindings: state.bindings,
            channels,
            diagnostics: this.diagnostics,
            nodeId: input.nodeId,
            sources: Object.fromEntries(
              state.orderedCandidates.map((c) => [c.sourceId, describeAgentSourceCandidate(c)]),
            ),
          }),
        resolveSandboxRevisionHash: async (source) => {
          const binding = state.bindings[source.sourceId]!;
          const authoredSource =
            binding.backing.kind === "programmatic"
              ? (binding.backing.semanticRevision ?? binding.backing.revision)
              : await readFile(binding.backing.sourcePath);
          return createHash("sha256")
            .update("sandbox-source\0")
            .update(authoredSource)
            .digest("hex");
        },
        resolvedConfig: config,
      },
    );

    const extensionMounts = compileExtensionMounts(input.manifest, state.composed, input.nodePath);
    for (const mount of extensionMounts) state.evaluation.requireRuntimeEntry(mount.mountSourceId);
    return {
      agent,
      bundledResources,
      channelRoutes: channelRoutes!,
      extensionMounts,
      sandboxWorkspaces,
    };
  }
}

async function compileAgentConfig(
  manifest: AgentSourceManifest,
  modelCatalog: CompiledRuntimeModelCatalogLoader,
  options: {
    readonly binding: AgentModuleBinding;
    readonly definition: unknown;
    readonly source: ModuleSourceRef;
  },
): Promise<{ readonly config: ResolvedAgentDefinition; readonly facts: StaticAgentConfigFacts }> {
  const { source } = options;
  const configPath =
    options.binding.backing.kind === "programmatic"
      ? source.logicalPath
      : normalizeLogicalPath(
          relative(
            isPathInsideOrEqual(resolve(manifest.agentRoot), resolve(manifest.appRoot, "agent"))
              ? resolve(manifest.appRoot, "agent")
              : resolve(manifest.appRoot),
            options.binding.backing.sourcePath,
          ),
        );
  if (!isDefinedAgent(options.definition) && !isDynamicSentinel(options.definition)) {
    throw new Error(`Export defineAgent({...}) from "${configPath}".`);
  }
  const def = normalizeAgentDefinition(
    options.definition,
    `Expected the agent config export "${source.exportName ?? "default"}" from "${configPath}" to match the public eve shape.`,
  );
  const resolveModel = async (
    value: PublicAgentTurnModelDefinition,
    purpose: string,
    extra: {
      readonly contextWindowTokens?: number;
      readonly promptCache?: AgentPromptCacheDefinition;
      readonly sourceField?: InternalAgentModelDefinition["sourceField"];
    },
  ) =>
    normalizeModelRef({
      ...extra,
      gatewayAgentTag: def.modelOptions?.gatewayAgentTag,
      modelCatalog,
      providerOptions: def.modelOptions?.providerOptions,
      purpose,
      source,
      sourcePath: configPath,
      value,
    });
  const isDynamic = isDynamicModelDefinition(def.model);
  const model = isDynamic
    ? undefined
    : await resolveModel(
        def.model as PublicAgentTurnModelDefinition,
        "the primary compaction trigger model",
        {
          contextWindowTokens: def.modelContextWindowTokens,
          promptCache: def.modelOptions?.promptCache,
        },
      );
  const compactionModel =
    def.compaction?.model === undefined
      ? undefined
      : await resolveModel(def.compaction.model, "the compaction summary model", {
          contextWindowTokens: def.compaction.modelContextWindowTokens,
          sourceField: "compaction.model",
        });
  const stripRouting = (m: InternalAgentModelDefinition & { readonly routing: ModelRouting }) => {
    const { routing: _r, ...rest } = m;
    return rest;
  };
  const configSource: ModuleSourceRef = {
    ...(source.exportName !== undefined && { exportName: source.exportName }),
    logicalPath: source.logicalPath,
    sourceId: source.sourceId,
    sourceKind: "module",
  };
  const facts: StaticAgentConfigFacts = {
    ...(def.build !== undefined && {
      build: {
        externalDependencies: def.build.externalDependencies && [...def.build.externalDependencies],
      },
    }),
    compaction: {
      ...(compactionModel !== undefined && { model: stripRouting(compactionModel) }),
      ...(def.compaction?.threshold !== undefined && {
        thresholdPercent: def.compaction.threshold,
      }),
    },
    ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
    ...(def.description !== undefined && { description: def.description }),
    ...(isDynamic && { dynamicModel: configSource }),
    ...(def.experimental?.workflow !== undefined && {
      experimental: { workflow: { ...def.experimental.workflow } },
    }),
    ...(def.limits !== undefined && {
      limits: {
        ...(def.limits.sessionTimeoutMs !== undefined && {
          sessionTimeoutMs: def.limits.sessionTimeoutMs,
        }),
        ...(def.limits.sessionUsage === false && { sessionUsage: false as const }),
      },
    }),
    ...(model !== undefined && { model: stripRouting(model), modelRouting: model.routing }),
    name: manifest.agentId,
    ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
    source: configSource,
    ...(def.tool !== undefined && { tool: def.tool }),
  };
  return { config: resolveAgentConfig(facts, options.definition), facts };
}

async function normalizeModelRef(input: {
  readonly contextWindowTokens?: number;
  readonly gatewayAgentTag?: boolean;
  readonly modelCatalog: CompiledRuntimeModelCatalogLoader;
  readonly promptCache?: AgentPromptCacheDefinition;
  readonly providerOptions?: Record<string, JsonObject>;
  readonly purpose: string;
  readonly source: ModuleSourceRef;
  readonly sourceField?: InternalAgentModelDefinition["sourceField"];
  readonly sourcePath: string;
  readonly value: PublicAgentTurnModelDefinition;
}): Promise<InternalAgentModelDefinition & { routing: ModelRouting }> {
  const providerOptions =
    input.providerOptions === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(input.providerOptions).map(([k, v]) => [k, parseJsonObject(v)]),
        );
  const checkCache = (routing: ModelRouting) => {
    if (
      input.promptCache !== undefined &&
      routing.kind === "gateway" &&
      routing.target !== "anthropic"
    ) {
      throw new Error(
        `${input.sourcePath}: modelOptions.promptCache applies to Anthropic models and to models eve calls directly, but "${formatLanguageModelGatewayId(input.value)}" routes through AI Gateway, which manages its own prompt caching. Remove promptCache, or configure Gateway caching with providerOptions.gateway.caching.`,
      );
    }
  };
  const withLimits = async (m: InternalAgentModelDefinition & { routing: ModelRouting }) => {
    if (input.contextWindowTokens !== undefined)
      return { ...m, contextWindowTokens: input.contextWindowTokens };
    const limits = await input.modelCatalog.getModelLimits(m.id).catch((error: unknown) => {
      throw new Error(
        `Failed to load AI Gateway model metadata for ${input.purpose} "${m.id}". ${toErrorMessage(error)}`,
        {
          cause: error,
        },
      );
    });
    if (limits === null) {
      throw new Error(
        `Cannot compile agent compaction because ${input.purpose} "${m.id}" does not have known AI Gateway context window metadata.`,
      );
    }
    return {
      ...m,
      contextWindowTokens: limits.contextWindowTokens,
      maxOutputTokens: limits.maxOutputTokens,
    };
  };
  const options = {
    ...(input.gatewayAgentTag !== undefined && { gatewayAgentTag: input.gatewayAgentTag }),
    ...(input.promptCache !== undefined && { promptCache: input.promptCache }),
    providerOptions,
  };
  if (typeof input.value === "string") {
    const routing = classifyModelRouting(input.value, input.providerOptions);
    checkCache(routing);
    return await withLimits({ ...options, id: formatLanguageModelGatewayId(input.value), routing });
  }
  const shared = {
    ...options,
    source: { ...input.source, sourceKind: "module" as const },
    ...(input.sourceField !== undefined && { sourceField: input.sourceField }),
  };
  if (isDefinedModel(input.value)) {
    return await withLimits({
      ...shared,
      id: input.value.id,
      routing: classifyModelRouting(input.value, input.providerOptions),
    });
  }
  if (!isRuntimeLanguageModel(input.value)) {
    throw new Error(
      `Expected the authored agent config export "${input.source.exportName ?? "default"}" from "${input.sourcePath}" to provide a valid AI SDK language model.`,
    );
  }
  const routing = classifyModelRouting(input.value, input.providerOptions);
  checkCache(routing);
  const ref = { ...shared, id: formatLanguageModelGatewayId(input.value), routing };
  if (input.contextWindowTokens === undefined) {
    if (isChatGptModelRouting(routing)) return { ...ref, contextWindowTokens: 200_000 };
    if (isMockModel(input.value)) return { ...ref, contextWindowTokens: 1_000_000 };
    try {
      const hit = await input.modelCatalog.getByProviderModelId(
        input.value.provider,
        input.value.modelId,
      );
      if (hit) {
        return {
          ...ref,
          contextWindowTokens: hit.contextWindowTokens,
          id: hit.slug,
          maxOutputTokens: hit.maxOutputTokens,
        };
      }
    } catch {}
  }
  return await withLimits(ref);
}

const collectSelectedSourceIds = (composed: ComposedAgentModuleCandidates): Set<string> =>
  new Set([...composed.selected.values()].map((c) => c.sourceId));

function finalizeNodeSourceState(
  phaseOne: PhaseOneNodeSourceState,
  externalDependencies: readonly string[],
): FinalizedNodeSourceState {
  const { graph } = phaseOne;
  const patchBacking = <T extends AgentSourceBacking>(backing: T): T =>
    backing.kind === "filesystem"
      ? ({
          ...backing,
          externalDependencies: mergeExternalDependencies(
            externalDependencies,
            backing.externalDependencies,
          ),
        } as T)
      : backing;
  const composed: ComposedAgentModuleCandidates = {
    composition: {
      entries: graph.composed.composition.entries.map((e) => ({
        ...e,
        source: { ...e.source, backing: patchBacking(e.source.backing) },
      })),
    },
    selected: graph.composed.selected,
  };
  const selectedIds = collectSelectedSourceIds(composed);
  const bindings = Object.fromEntries(
    graph.orderedCandidates
      .filter(
        (c): c is AgentModuleCandidate => selectedIds.has(c.sourceId) && isAgentModuleCandidate(c),
      )
      .map((c) => [
        c.sourceId,
        createAgentModuleBinding({ ...c, backing: patchBacking(c.backing) }),
      ]),
  );
  phaseOne.evaluation.setBindings(bindings);
  return { ...graph, bindings, composed, evaluation: phaseOne.evaluation };
}

function applyToolPolicies(
  phaseOne: PhaseOneNodeSourceState,
  config: ResolvedAgentDefinition,
): void {
  const filterDefaults = (keepDefault: (slot: string) => boolean) => {
    phaseOne.graph.composed = composeAgentModuleCandidates(
      phaseOne.graph.orderedCandidates.filter(
        (c) => c.layer !== "framework-default" || keepDefault(canonicalSourceSlot(c.logicalPath)),
      ),
    );
  };
  if (config.tool === false) {
    const overridden = phaseOne.graph.orderedCandidates.some(
      (c) =>
        c.layer !== "framework-default" && canonicalSourceSlot(c.logicalPath) === "tools/agent",
    );
    if (!overridden) filterDefaults((slot) => slot !== "tools/agent");
  }
  if (config.defaultTools === false) {
    const overridden = new Set(
      phaseOne.graph.orderedCandidates
        .filter((c) => c.layer !== "framework-default")
        .map((c) => canonicalSourceSlot(c.logicalPath)),
    );
    filterDefaults((slot) => !slot.startsWith("tools/") || overridden.has(slot));
  }
}

function canDisableToolWithoutSelectedSource(
  state: FinalizedNodeSourceState,
  toolName: string,
  collections: readonly ResolvedScheduleCollection[],
): boolean {
  return (
    state.projected.subagents.some((e) => e.source.subagentId === toolName) ||
    collections.some((c) => scheduleCollectionToolSlot(c) === toolName) ||
    state.orderedCandidates.some((c) => {
      if (c.backing.kind === "resource") return false;
      const slot = canonicalSourceSlot(c.logicalPath);
      return (
        (slot === "memory" || slot.startsWith("memory/")) &&
        deriveMemorySlot(c.logicalPath) === toolName
      );
    })
  );
}

function expectSubagentDescription(
  config: ResolvedAgentDefinition,
  source: LocalSubagentSourceRef,
): string {
  if (config.description === undefined || config.description.trim().length === 0) {
    throw new Error(`Subagent "${source.logicalPath}" must define a non-empty description.`);
  }
  return config.description;
}

function resolveExtensionMountSource(
  manifest: AgentSourceManifest,
  mount: AgentSourceManifest["resolvedExtensions"][number],
  nodePath: string,
) {
  const ref =
    mount.programmaticDeclaration ??
    manifest.extensions.find((e) => mountRefNamespace(e.logicalPath) === mount.namespace);
  if (ref === undefined) return undefined;
  return {
    logicalPath: ref.logicalPath,
    mountId: extensionMountId(nodePath, mount.namespace),
    mountSourceId: ref.sourceId,
    mountSourcePath: posix.join(manifest.agentRoot, ref.logicalPath),
  };
}

function createExtensionCompileMounts(manifest: AgentSourceManifest, nodePath: string) {
  const mounts = new Map<string, ExtensionCompileMount>();
  const sourceIds = new Map<string, string>();
  for (const mount of manifest.resolvedExtensions) {
    const src = resolveExtensionMountSource(manifest, mount, nodePath);
    if (src === undefined) continue;
    sourceIds.set(src.mountId, src.mountSourceId);
    mounts.set(src.mountId, {
      entry:
        mount.programmaticDeclaration === undefined
          ? {
              mountSourcePath: src.mountSourcePath,
              packageName: mount.packageName,
              sourceRoot: mount.sourceRoot,
              specifier: mount.specifier,
            }
          : mount.programmaticDeclaration.inlineMount === true
            ? {
                config: mount.programmaticDeclaration.config,
                declarationPath: mount.programmaticDeclaration.entryPath,
                mountSourcePath: src.mountSourcePath,
                packageName: mount.packageName,
                sourceRoot: mount.sourceRoot,
                specifier: mount.specifier,
              }
            : undefined,
      mountId: src.mountId,
      sourceRoot: mount.sourceRoot,
    });
  }
  return { mounts, sourceIds };
}

function compileExtensionMounts(
  manifest: AgentSourceManifest,
  composed: ComposedAgentModuleCandidates,
  nodePath: string,
): ExtensionMountMetadata[] {
  const selected = collectSelectedSourceIds(composed);
  return manifest.resolvedExtensions.flatMap((mount) => {
    const src = resolveExtensionMountSource(manifest, mount, nodePath);
    if (src === undefined || !selected.has(src.mountSourceId)) return [];
    return [
      {
        externalDependencies: [...mount.externalDependencies],
        mountId: src.mountId,
        mountLogicalPath: src.logicalPath,
        mountSourceId: src.mountSourceId,
        mountSourcePath: src.mountSourcePath,
        namespace: mount.namespace,
        packageName: mount.packageName,
        ...(mount.programmaticDeclaration !== undefined && {
          programmaticImport: {
            config: mount.programmaticDeclaration.config,
            entryPath: mount.programmaticDeclaration.entryPath,
            specifier: mount.programmaticDeclaration.importSpecifier,
          },
        }),
        sourceRoot: mount.sourceRoot,
        specifier: mount.specifier,
      },
    ];
  });
}

const mergeExternalDependencies = (
  ...lists: ReadonlyArray<readonly string[] | undefined>
): string[] => [...new Set(lists.flatMap((l) => l ?? []))];
