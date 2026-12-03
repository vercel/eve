import { randomUUID } from "node:crypto";
import { posix, resolve } from "node:path";

import { loadExtensionContribution } from "#agent-graph/load-extension.js";
import type {
  AgentInstructionSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSpec,
  AgentSubagentSpec,
} from "#agent-graph/spec.js";
import {
  assertStaticConnectionOwnership,
  assertSubscriptionSourceNamesDistinct,
} from "#compiler/connection-ownership.js";
import {
  applyAgentToolPolicy,
  applyDefaultToolPolicy,
  canDisableToolWithoutSelectedSource,
} from "#compiler/default-tool-policy.js";
import {
  noDevelopmentExtensions,
  prepareDevelopmentExtensions,
} from "#compiler/development-extensions.js";
import { summarizeCompilerDiagnostics, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import { bindingMountId } from "#compiler/extension-mount-bindings.js";
import type { ExtensionCompileMount } from "#compiler/load-binding-namespace.js";
import {
  createCompiledAgentManifest,
  createCompiledAgentNodeManifest,
  createCompiledAgentResources,
  createCompiledSubagentNodeId,
  ROOT_COMPILED_AGENT_NODE_ID,
  type CompiledAgentManifest,
  type CompiledAgentNodeManifest,
  type CompiledAgentResources,
  type CompiledChannelDefinition,
  type CompiledConnectionDefinition,
  type CompiledDefinition,
  type CompiledInstructionsDefinition,
  type CompiledRemoteAgentNode,
  type CompiledSandboxDefinition,
  type CompiledScheduleCollectionDefinition,
  type CompiledScheduleDefinition,
  type CompiledSkillDefinition,
  type CompiledSubagentNode,
  type CompiledToolDefinition,
} from "#compiler/manifest.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import {
  markConfigRuntimeEntries,
  NodeModuleEvaluationContext,
} from "#compiler/module-lifecycle.js";
import {
  collectRuntimeModuleBindingsForManifest,
  type CompiledModuleMap,
} from "#compiler/module-map.js";
import { compileAgentConfig } from "#compiler/normalize-agent-config.js";
import { compileChannelDefinition } from "#compiler/normalize-channel.js";
import { compileConnectionDefinition } from "#compiler/normalize-connection.js";
import { compileHookEntry, compileMemoryDefinition } from "#compiler/normalize-definitions.js";
import {
  loadModuleBackedDefinition,
  type ManifestCompileContext,
} from "#compiler/normalize-helpers.js";
import { compileInstructionsEntry } from "#compiler/normalize-instructions.js";
import {
  assertNonExtensionSpecialTool,
  assertRootOnlyConfig,
  collectSelectedSourceIds,
  compileChannelRoutes,
  compileExtensionMounts,
  createCompiledRemoteAgent,
  createExtensionCompileMounts,
  expectSubagentDescription,
  finalizeNodeSourceState,
  loadSelectedNodeConfig,
  mergeExternalDependencies,
  withDiagnosticsSummary,
  withExtensionNamespace,
} from "#compiler/normalize-manifest-helpers.js";
import type {
  CompileAgentManifestOptions,
  ComposedNodeSourceGraph,
  FinalizedNodeSourceState,
  NodeCompileInput,
  PhaseOneNodeSourceState,
} from "#compiler/normalize-manifest-types.js";
import { compileSandboxDefinition } from "#compiler/normalize-sandbox.js";
import { compileScheduleDefinition } from "#compiler/normalize-schedule.js";
import {
  assertScheduleCollectionNameAvailable,
  assertScheduleCollectionNamesDistinctFromSchedules,
  compileScheduleCollectionDefinitions,
} from "#compiler/normalize-schedule-collection.js";
import { assertSkillNameAvailable, compileSkillSource } from "#compiler/normalize-skill.js";
import {
  assertRemoteAgentDefinitionHasNoLocalPackageEntries,
  normalizeSubagentConfig,
} from "#compiler/normalize-subagent.js";
import { compileToolEntry } from "#compiler/normalize-tool.js";
import {
  listApplicationModulePaths,
  projectAgentSources,
  projectSelectedSources,
  qualifyExtensionContributionLogicalPath,
  type ProjectedAgentSources,
  type ProjectedSubagentSource,
} from "#compiler/project-sources.js";
import { resolveWorkspaceSubagentDefinition } from "#compiler/resolve-workspace-subagent.js";
import {
  canonicalSourceSlot,
  composeAgentModuleCandidates,
  createAgentModuleBinding,
  disableComposedCandidate,
  extensionMountId,
  isAgentModuleCandidate,
  type AgentModuleCandidate,
  type AgentSourceCandidate,
  type AgentSourceLayer,
  type AgentSourceOwner,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import {
  createAgentSourceManifest,
  createLocalSubagentSourceRef,
  type AgentSourceManifest,
} from "#discover/manifest.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import { pruneAuthoredModuleCache } from "#internal/authored-module-cache.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineInstructions } from "#public/definitions/instructions.js";
import { defineSandbox } from "#public/definitions/sandbox.js";
import { defineSkill } from "#public/definitions/skill.js";
import { workspaceSubagentName } from "#public/definitions/workspace-agent.js";
import { isSandboxEnvironment } from "#shared/sandbox-environment.js";
import { isScheduleCollectionDefinition } from "#shared/schedule-collection-definition.js";
import { SKILL_BRAND } from "#shared/skill-definition.js";

export type { CompileAgentManifestOptions } from "#compiler/normalize-manifest-types.js";

export interface SpecExtraModule {
  readonly exportName?: string;
  readonly loadNamespace: () => Promise<ProgrammaticModuleNamespace>;
  readonly logicalPath: string;
  readonly semanticRevision?: string;
}

export async function compileAgentManifest(
  manifest: AgentSourceManifest,
  options: CompileAgentManifestOptions = {},
): Promise<CompiledAgentManifest> {
  return (await compileAgentManifestWithModuleGraph(manifest, options)).manifest;
}

export async function compileAgentManifestWithModuleGraph(
  manifest: AgentSourceManifest,
  options: CompileAgentManifestOptions = {},
): Promise<{
  readonly manifest: CompiledAgentManifest;
  readonly moduleGraph: AuthoredModuleGraph;
}> {
  const context: ManifestCompileContext = {
    modelCatalog: options.modelCatalog ?? createCompiledRuntimeModelCatalogLoader(manifest.appRoot),
  };
  const diagnostics = options.diagnostics ?? [];
  const developmentExtensions = await prepareDevelopmentExtensions({
    diagnostics,
    manifest,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    selection: options.developmentExtensions ?? noDevelopmentExtensions(),
  });
  const moduleGraph = createAuthoredModuleGraph(
    listApplicationModulePaths(developmentExtensions.manifest),
    { appRoot: manifest.appRoot },
  );
  const compiler = new AgentGraphCompiler(
    context,
    diagnostics,
    moduleGraph,
    developmentExtensions.liveLoaders,
  );
  const rootInput: NodeCompileInput = {
    developmentExtensionCandidates: developmentExtensions.candidates,
    inheritedExternalDependencies: [],
    isRoot: true,
    layer: "application",
    manifest: developmentExtensions.manifest,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    nodePath: "",
    owner: { kind: "application" },
  };
  const rootPhaseOne = await compiler.prepareNode(rootInput);
  const root = await compiler.compileLocalNode(
    rootInput,
    rootPhaseOne,
    rootPhaseOne.selectedConfig.definition,
  );
  const diagnosticsSummary = summarizeCompilerDiagnostics(diagnostics);
  const compiled = createCompiledAgentManifest({
    ...root.manifest,
    diagnosticsSummary,
    subagents: withDiagnosticsSummary(root.descendants, diagnosticsSummary),
  });
  void pruneAuthoredModuleCache();
  moduleGraph.warnIfBundledPerModule();
  return { manifest: compiled, moduleGraph };
}

export async function compileAgentSpec(
  spec: AgentSpec,
  options: {
    readonly diagnostics?: CompilerDiagnostic[];
    readonly extraModules?: readonly SpecExtraModule[];
    readonly modelCatalog?: ManifestCompileContext["modelCatalog"];
    readonly revision?: string;
  } = {},
): Promise<{
  readonly manifest: CompiledAgentManifest;
  readonly moduleMap: CompiledModuleMap;
}> {
  const appRoot = resolve(spec.appRoot ?? process.cwd());
  const agentRoot = `${appRoot}/agent`;
  const context: ManifestCompileContext = {
    modelCatalog: options.modelCatalog ?? createCompiledRuntimeModelCatalogLoader(appRoot),
  };
  const diagnostics = options.diagnostics ?? [];
  const revision = options.revision ?? `spec:${randomUUID()}`;
  const liveLoaders = new Map<string, () => Promise<ProgrammaticModuleNamespace>>();
  const projectedByNode = new Map<string, ProjectedAgentSources>();

  const projectSpecNode = async (
    nodeSpec: AgentNodeSpec,
    nodeId: string,
    nodePath: string,
  ): Promise<AgentSourceManifest> => {
    const nodeAgentId = nodeSpec.name ?? "agent";
    const manifest = createAgentSourceManifest({ agentId: nodeAgentId, agentRoot, appRoot });
    const candidates: AgentSourceCandidate[] = [];
    const subagents: ProjectedSubagentSource[] = [];
    const addModule = (input: {
      readonly exportName?: string;
      readonly layer: AgentSourceLayer;
      readonly loadNamespace: () => Promise<ProgrammaticModuleNamespace>;
      readonly logicalPath: string;
      readonly mountId?: string;
      readonly owner: AgentSourceOwner;
      readonly semanticRevision?: string;
      readonly sourceId: string;
    }) => {
      liveLoaders.set(input.sourceId, input.loadNamespace);
      candidates.push(
        Object.freeze({
          backing: Object.freeze({
            kind: "programmatic" as const,
            ...(input.mountId !== undefined && { mountId: input.mountId }),
            moduleId: input.logicalPath,
            registryId: `spec:${nodeId}`,
            revision,
            ...(input.semanticRevision !== undefined && {
              semanticRevision: input.semanticRevision,
            }),
          }),
          ...(input.exportName !== undefined && { exportName: input.exportName }),
          form: "direct" as const,
          layer: input.layer,
          logicalPath: input.logicalPath,
          nodeId,
          owner: input.owner,
          sourceId: input.sourceId,
        }),
      );
    };
    const addValue = (
      logicalPath: string,
      value: unknown,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      sourceIdPrefix: string,
      mountId?: string,
    ) => {
      const sourceId = `${sourceIdPrefix}${logicalPath}`;
      addModule({
        layer,
        loadNamespace: async () => ({ default: value }),
        logicalPath,
        mountId,
        owner,
        sourceId,
      });
    };
    const addSubagent = async (
      subName: string,
      subSpec: AgentSubagentSpec,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      namespace: string | undefined,
      mountId: string | undefined,
    ) => {
      const qualifiedName = namespace === undefined ? subName : `${namespace}__${subName}`;
      if (qualifiedName === "agent") {
        throw new Error(
          `Subagent "subagents/${qualifiedName}" uses the reserved name "agent". Rename its path; eve reserves "agent" for the built-in root-copy target.`,
        );
      }
      const logicalPath =
        subSpec.kind === "local" ? `subagents/${qualifiedName}` : `subagents/${qualifiedName}.ts`;
      const sourceId =
        namespace === undefined
          ? `subagents/${qualifiedName}`
          : `ext:${namespace}:subagents/${qualifiedName}`;
      const subNodeId = createCompiledSubagentNodeId(nodeId, sourceId);
      const subNodePath = posix.join(
        mountId ?? posix.join(nodePath, "subagents"),
        ...(mountId === undefined ? [subName] : ["subagents", subName]),
      );
      const childManifest =
        subSpec.kind === "local"
          ? await projectSpecNode(
              { ...subSpec.spec, name: subSpec.spec.name ?? qualifiedName },
              subNodeId,
              subNodePath,
            )
          : createAgentSourceManifest({ agentId: qualifiedName, agentRoot, appRoot });
      if (subSpec.kind !== "local") {
        const configSourceId = subSpec.kind === "remote" ? sourceId : `${sourceId}:config`;
        const configValue = subSpec.kind === "remote" ? subSpec.definition : subSpec.resolver;
        liveLoaders.set(configSourceId, async () => ({ default: configValue }));
        projectedByNode.set(subNodeId, {
          candidates: [
            Object.freeze({
              backing: Object.freeze({
                kind: "programmatic" as const,
                moduleId: "agent.ts",
                registryId: `spec:${subNodeId}`,
                revision,
              }),
              form: "direct" as const,
              layer,
              logicalPath: "agent.ts",
              nodeId: subNodeId,
              owner,
              sourceId: configSourceId,
            }),
          ],
          resources: [],
          subagents: [],
        });
      }
      const source = createLocalSubagentSourceRef({
        entryPath: `${agentRoot}/${logicalPath}`,
        logicalPath,
        manifest: childManifest,
        rootPath: `${agentRoot}/subagents/${qualifiedName}`,
        sourceId,
        subagentId: qualifiedName,
      });
      const candidate: AgentSourceCandidate = {
        backing: { kind: "resource", sourcePath: source.entryPath },
        form: "direct",
        layer,
        logicalPath,
        nodeId,
        owner,
        sourceId,
      };
      candidates.push(candidate);
      subagents.push({
        candidate,
        ...(mountId !== undefined && { mountId }),
        nodePath: subNodePath,
        owner,
        source,
      });
    };

    const addInstructions = (
      entries: AgentInstructionSpec | readonly AgentInstructionSpec[] | undefined,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      namespace: string | undefined,
      prefix: string,
      mountId?: string,
    ) => {
      if (entries === undefined) return;
      const list = Array.isArray(entries) ? entries : [entries];
      list.forEach((entry, index) => {
        const rawPath = list.length === 1 ? "instructions.ts" : `instructions/${index}.ts`;
        const logicalPath =
          namespace === undefined
            ? rawPath
            : qualifyExtensionContributionLogicalPath(rawPath, namespace);
        const value = typeof entry === "string" ? defineInstructions({ content: entry }) : entry;
        addValue(logicalPath, value, layer, owner, prefix, mountId);
      });
    };

    const addRecord = (
      folder: string,
      record: Readonly<Record<string, unknown>> | undefined,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      namespace: string | undefined,
      prefix: string,
      mountId?: string,
      transform?: (value: unknown) => unknown,
    ) => {
      if (record === undefined) return;
      for (const [name, raw] of Object.entries(record)) {
        const logicalPath =
          namespace === undefined
            ? `${folder}/${name}.ts`
            : qualifyExtensionContributionLogicalPath(`${folder}/${name}.ts`, namespace);
        addValue(
          logicalPath,
          transform === undefined ? raw : transform(raw),
          layer,
          owner,
          prefix,
          mountId,
        );
      }
    };

    const normalizeSkillValue = (raw: unknown) => {
      if (
        isDynamicSentinel(raw) ||
        (typeof raw === "object" && raw !== null && SKILL_BRAND in raw)
      ) {
        return raw;
      }
      const entry = raw as {
        readonly content?: unknown;
        readonly description?: unknown;
        readonly metadata?: Readonly<Record<string, string>>;
      };
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.description === "string" &&
        typeof entry.content === "string"
      ) {
        return defineSkill({
          content: entry.content,
          description: entry.description,
          ...(entry.metadata !== undefined && { metadata: entry.metadata }),
        });
      }
      return raw;
    };

    const addContribution = async (
      contrib: Pick<
        AgentNodeSpec,
        | "channels"
        | "connections"
        | "hooks"
        | "instructions"
        | "schedules"
        | "skills"
        | "subagents"
        | "tools"
      >,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      namespace: string | undefined,
      prefix: string,
      mountId?: string,
    ) => {
      addInstructions(contrib.instructions, layer, owner, namespace, prefix, mountId);
      for (const folder of [
        "tools",
        "skills",
        "hooks",
        "connections",
        "channels",
        "schedules",
      ] as const) {
        addRecord(
          folder,
          contrib[folder],
          layer,
          owner,
          namespace,
          prefix,
          mountId,
          folder === "skills" ? normalizeSkillValue : undefined,
        );
      }
      if (contrib.subagents !== undefined) {
        for (const [subName, subSpec] of Object.entries(contrib.subagents)) {
          await addSubagent(subName, subSpec, layer, owner, namespace, mountId);
        }
      }
    };

    const experimental =
      nodeSpec.experimental !== undefined || nodeSpec.workflow !== undefined
        ? {
            ...nodeSpec.experimental,
            ...(nodeSpec.workflow !== undefined && { workflow: nodeSpec.workflow }),
          }
        : undefined;
    const configDef = defineAgent({
      ...(nodeSpec.approval !== undefined && { approval: nodeSpec.approval }),
      ...(nodeSpec.compaction !== undefined && { compaction: nodeSpec.compaction }),
      ...(nodeSpec.defaultTools !== undefined && { defaultTools: nodeSpec.defaultTools }),
      ...(nodeSpec.description !== undefined && { description: nodeSpec.description }),
      ...(experimental !== undefined && { experimental }),
      ...(nodeSpec.limits !== undefined && { limits: nodeSpec.limits }),
      model: nodeSpec.model,
      ...(nodeSpec.modelContextWindowTokens !== undefined && {
        modelContextWindowTokens: nodeSpec.modelContextWindowTokens,
      }),
      ...(nodeSpec.reasoning !== undefined && { reasoning: nodeSpec.reasoning }),
      ...(nodeSpec.tool !== undefined && { tool: nodeSpec.tool }),
    } as Parameters<typeof defineAgent>[0]);
    const appOwner: AgentSourceOwner = { kind: "application" };
    const appPrefix = `spec:${nodeId}:`;
    const rootHasExtraAgentConfig =
      nodeId === ROOT_COMPILED_AGENT_NODE_ID &&
      (options.extraModules?.some((mod) => canonicalSourceSlot(mod.logicalPath) === "agent") ??
        false);
    if (!rootHasExtraAgentConfig) {
      addValue("agent.ts", configDef, "application", appOwner, appPrefix);
    }

    if (nodeSpec.sandbox !== undefined) {
      addModule({
        layer: "application",
        loadNamespace: async () => toSandboxNamespace(nodeSpec.sandbox!),
        logicalPath: "sandbox.ts",
        owner: appOwner,
        sourceId: `${appPrefix}sandbox.ts`,
      });
    }
    await addContribution(nodeSpec, "application", appOwner, undefined, appPrefix);
    if (nodeSpec.memory !== undefined) {
      addValue("memory.ts", nodeSpec.memory, "application", appOwner, appPrefix);
    }

    if (nodeSpec.extensions !== undefined) {
      for (const [namespace, entry] of Object.entries(nodeSpec.extensions)) {
        const contribution = await loadExtensionContribution(namespace, entry, appRoot);
        const mountId = extensionMountId(nodePath, namespace);
        await addContribution(
          contribution,
          "extension-package",
          {
            kind: "extension",
            mountId,
            namespace,
            packageName: `extension:${namespace}`,
          },
          namespace,
          `spec:${nodeId}:ext:${namespace}:`,
          mountId,
        );
      }
    }

    if (nodeId === ROOT_COMPILED_AGENT_NODE_ID && options.extraModules !== undefined) {
      for (const mod of options.extraModules) {
        addModule({
          exportName: mod.exportName,
          layer: "application",
          loadNamespace: mod.loadNamespace,
          logicalPath: mod.logicalPath,
          owner: appOwner,
          semanticRevision: mod.semanticRevision,
          sourceId: `${appPrefix}extra:${mod.logicalPath}`,
        });
      }
    }

    projectedByNode.set(nodeId, { candidates, resources: [], subagents });
    return manifest;
  };

  const rootManifest = await projectSpecNode(spec.root, ROOT_COMPILED_AGENT_NODE_ID, "");
  const compiler = new AgentGraphCompiler(
    context,
    diagnostics,
    undefined,
    liveLoaders,
    projectedByNode,
  );
  const rootInput: NodeCompileInput = {
    inheritedExternalDependencies: [],
    isRoot: true,
    layer: "application",
    manifest: rootManifest,
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    nodePath: "",
    owner: { kind: "application" },
  };
  const rootPhaseOne = await compiler.prepareNode(rootInput);
  const root = await compiler.compileLocalNode(
    rootInput,
    rootPhaseOne,
    rootPhaseOne.selectedConfig.definition,
  );
  const diagnosticsSummary = summarizeCompilerDiagnostics(diagnostics);
  const compiled = createCompiledAgentManifest({
    ...root.manifest,
    diagnosticsSummary,
    subagents: withDiagnosticsSummary(root.descendants, diagnosticsSummary),
  });
  const moduleMap = await compiler.collectRuntimeModuleMap(compiled);
  return { manifest: compiled, moduleMap };
}

function toSandboxNamespace(sandbox: AgentSandboxSpec): ProgrammaticModuleNamespace {
  if (isSandboxEnvironment(sandbox)) {
    return {
      default: defineSandbox(() => sandbox.open()),
      environment: sandbox,
    };
  }
  if (typeof sandbox === "object" && sandbox !== null && "default" in sandbox) {
    return {
      default: sandbox.default,
      ...(sandbox.environment !== undefined && { environment: sandbox.environment }),
    };
  }
  return { default: sandbox };
}

class AgentGraphCompiler {
  private readonly context: ManifestCompileContext;
  private readonly diagnostics: CompilerDiagnostic[];
  private readonly moduleGraph: AuthoredModuleGraph | undefined;
  private readonly liveLoaders: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>;
  private readonly projectedByNode: ReadonlyMap<string, ProjectedAgentSources> | undefined;
  private readonly evaluationsByNode = new Map<string, NodeModuleEvaluationContext>();
  private readonly mounts = new Map<string, ExtensionCompileMount>();
  private readonly evaluationId = randomUUID();

  constructor(
    context: ManifestCompileContext,
    diagnostics: CompilerDiagnostic[],
    moduleGraph: AuthoredModuleGraph | undefined,
    liveLoaders: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>,
    projectedByNode?: ReadonlyMap<string, ProjectedAgentSources>,
  ) {
    this.context = context;
    this.diagnostics = diagnostics;
    this.moduleGraph = moduleGraph;
    this.liveLoaders = liveLoaders;
    this.projectedByNode = projectedByNode;
  }

  async collectRuntimeModuleMap(manifest: CompiledAgentManifest): Promise<CompiledModuleMap> {
    const nodes: CompiledModuleMap["nodes"] = {};
    const scopes = [
      {
        modules: collectRuntimeModuleBindingsForManifest(manifest),
        nodeId: ROOT_COMPILED_AGENT_NODE_ID,
      },
      ...[...manifest.subagents]
        .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
        .map((sub) => ({
          modules: collectRuntimeModuleBindingsForManifest(sub.agent),
          nodeId: sub.nodeId,
        })),
    ];
    for (const scope of scopes) {
      const evaluation = this.evaluationsByNode.get(scope.nodeId);
      const modules: Record<string, ProgrammaticModuleNamespace> = {};
      for (const { sourceId } of scope.modules) {
        if (evaluation === undefined) {
          throw new Error(`Missing evaluation context for node "${scope.nodeId}".`);
        }
        modules[sourceId] = await evaluation.loadNamespace(sourceId);
      }
      nodes[scope.nodeId] = { modules };
    }
    return { nodes };
  }

  async compileLocalNode(
    input: NodeCompileInput,
    phaseOne: PhaseOneNodeSourceState,
    configDefinition: unknown,
  ): Promise<{
    readonly descendants: readonly CompiledSubagentNode[];
    readonly manifest: CompiledAgentNodeManifest;
  }> {
    let config = await compileAgentConfig(input.manifest, this.context, {
      binding: phaseOne.selectedConfig.binding,
      definition: configDefinition,
      source: phaseOne.selectedConfig.source,
    });
    assertRootOnlyConfig(config, input.isRoot, input.manifest.agentId);
    applyAgentToolPolicy(phaseOne, config);
    applyDefaultToolPolicy(phaseOne, config);
    const externalDependencies = mergeExternalDependencies(
      input.inheritedExternalDependencies,
      config.build?.externalDependencies,
      input.manifest.resolvedExtensions.flatMap((m) => m.externalDependencies),
    );
    if (externalDependencies.length > 0) {
      config = { ...config, build: { ...config.build, externalDependencies } };
    }
    const state = finalizeNodeSourceState(phaseOne, externalDependencies);
    markConfigRuntimeEntries(config, state.evaluation);
    const resources = await this.compileResources(input, state);
    const children = await this.compileChildren(input, state, externalDependencies);
    return {
      descendants: children.nodes,
      manifest: createCompiledAgentNodeManifest({
        ...resources,
        config,
        remoteAgents: children.remoteAgents,
      }),
    };
  }

  private async compileChildren(
    input: NodeCompileInput,
    state: FinalizedNodeSourceState,
    inheritedExternalDependencies: readonly string[],
  ): Promise<{
    readonly nodes: readonly CompiledSubagentNode[];
    readonly remoteAgents: readonly CompiledRemoteAgentNode[];
  }> {
    const nodes: CompiledSubagentNode[] = [];
    const remoteAgents: CompiledRemoteAgentNode[] = [];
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
        parentNodeId: input.nodeId,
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
        const sourceId = phaseOne.selectedConfig.source.sourceId;
        phaseOne.evaluation.setBindings({ [sourceId]: phaseOne.selectedConfig.binding });
        phaseOne.evaluation.requireRuntimeEntry(sourceId);
        const binding = phaseOne.evaluation.finalizeBindings()[sourceId];
        if (binding === undefined) {
          throw new Error(`Remote subagent "${nodeId}" has no finalized config binding.`);
        }
        const parentEvaluation = this.evaluationsByNode.get(input.nodeId);
        if (parentEvaluation !== undefined) {
          const parentBindings = {
            ...state.bindings,
            [source.sourceId]: phaseOne.selectedConfig.binding,
          };
          parentEvaluation.setBindings(parentBindings);
        }
        remoteAgents.push(
          createCompiledRemoteAgent({
            binding,
            definition: remoteDefinition,
            nodeId,
            owner: projected.owner,
            parentNodeId: input.nodeId,
            source,
            sourceRef: phaseOne.selectedConfig.source,
          }),
        );
        continue;
      }

      const base = {
        backing: projected.candidate.backing,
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
        const local = await this.compileLocalNode(childInput, phaseOne, normalized.definition);
        nodes.push(
          {
            ...base,
            agent: local.manifest,
            description: expectSubagentDescription(local.manifest.config, source),
          },
          ...local.descendants,
        );
        continue;
      }
      const externalDependencies = mergeExternalDependencies(
        inheritedExternalDependencies,
        source.manifest.resolvedExtensions.flatMap((m) => m.externalDependencies),
      );
      const finalState = finalizeNodeSourceState(phaseOne, externalDependencies);
      finalState.evaluation.requireRuntimeEntry(phaseOne.selectedConfig.source.sourceId);
      const resources = await this.compileResources(childInput, finalState);
      const children = await this.compileChildren(childInput, finalState, externalDependencies);
      nodes.push(
        {
          ...base,
          agent: createCompiledAgentResources({
            ...resources,
            remoteAgents: children.remoteAgents,
          }),
          configResolver: {
            exportName: phaseOne.selectedConfig.source.exportName,
            logicalPath: phaseOne.selectedConfig.source.logicalPath,
            sourceId: phaseOne.selectedConfig.source.sourceId,
            sourceKind: "module",
          },
        },
        ...children.nodes,
      );
    }
    return { nodes, remoteAgents };
  }

  private composeNodeSources(input: NodeCompileInput): ComposedNodeSourceGraph {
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
    return {
      composed,
      orderedCandidates,
      projected,
      sourcesBySourceId: new Map(sources.map((e) => [e.candidate.sourceId, e])),
      subagentsBySourceId: new Map(projected.subagents.map((e) => [e.candidate.sourceId, e])),
    };
  }

  async prepareNode(input: NodeCompileInput): Promise<PhaseOneNodeSourceState> {
    const graph = this.composeNodeSources(input);
    const { mounts, sourceIds } = createExtensionCompileMounts(input.manifest, input.nodePath);
    for (const [mountId, mount] of mounts) this.mounts.set(mountId, mount);
    const evaluation = new NodeModuleEvaluationContext(
      (binding) => sourceIds.get(bindingMountId(binding) ?? ""),
      this.mounts,
      this.evaluationId,
      input.manifest.appRoot,
      this.moduleGraph,
      this.liveLoaders,
    );
    this.evaluationsByNode.set(input.nodeId, evaluation);
    evaluation.setBindings(
      Object.fromEntries(
        [...graph.composed.selected.values()]
          .filter(isAgentModuleCandidate)
          .map((c) => [c.sourceId, createAgentModuleBinding(c)]),
      ),
    );
    return {
      evaluation,
      graph,
      selectedConfig: await loadSelectedNodeConfig(graph, evaluation),
    };
  }

  private async compileResources(
    input: NodeCompileInput,
    state: FinalizedNodeSourceState,
  ): Promise<CompiledAgentResources> {
    const tools: CompiledToolDefinition[] = [];
    const definitions: CompiledDefinition[] = [];
    const skills: CompiledSkillDefinition[] = [];
    const instructions: CompiledInstructionsDefinition[] = [];
    const connections: CompiledConnectionDefinition[] = [];
    const schedules: CompiledScheduleDefinition[] = [];
    const scheduleCollections: CompiledScheduleCollectionDefinition[] = [];
    const channels: CompiledChannelDefinition[] = [];
    const subscribingChannelNames = new Set<string>();
    let sandbox: CompiledSandboxDefinition | undefined;
    const selectedSourceIds = collectSelectedSourceIds(state.composed);
    const { loadNamespace } = state.evaluation;
    const isSchedule = (c: AgentSourceCandidate) =>
      state.sourcesBySourceId.get(c.sourceId)?.kind === "schedule";

    for (const candidate of [
      ...state.orderedCandidates.filter(isSchedule),
      ...state.orderedCandidates.filter((c) => !isSchedule(c)),
    ]) {
      if (!selectedSourceIds.has(candidate.sourceId)) continue;
      const entry = state.sourcesBySourceId.get(candidate.sourceId);
      if (entry === undefined) continue;
      const binding = state.bindings[candidate.sourceId];
      const options = { binding, loadNamespace, owner: candidate.owner };
      switch (entry.kind) {
        case "config":
        case "extension":
          break;
        case "channel": {
          const result = await compileChannelDefinition(input.manifest.agentRoot, entry.source, {
            binding: binding!,
            loadNamespace,
          });
          if (result.kind === "disabled") {
            state.composed = disableComposedCandidate({ candidate, composed: state.composed });
            delete state.bindings[candidate.sourceId];
            selectedSourceIds.delete(candidate.sourceId);
          } else {
            channels.push(...result.definitions);
            if (result.offersSubscriptions) subscribingChannelNames.add(result.name);
          }
          break;
        }
        case "connection": {
          const result = await compileConnectionDefinition(input.manifest.agentRoot, entry.source, {
            binding: binding!,
            loadNamespace,
          });
          if (result.kind === "connection") {
            if (
              result.definition.experimental_events === true &&
              input.nodeId !== ROOT_COMPILED_AGENT_NODE_ID
            ) {
              throw new Error("experimental_events currently requires a root-agent connection.");
            }
            connections.push(result.definition);
          } else definitions.push(withExtensionNamespace(result.definition, candidate.owner));
          state.evaluation.requireRuntimeEntry(candidate.sourceId);
          break;
        }
        case "hook":
          definitions.push(
            await compileHookEntry(entry.source, { binding: binding!, loadNamespace }),
          );
          state.evaluation.requireRuntimeEntry(candidate.sourceId);
          break;
        case "instructions": {
          const result = await compileInstructionsEntry(
            input.manifest.agentRoot,
            entry.source,
            options,
          );
          if (result.kind === "instructions") instructions.push(result.definition);
          else {
            definitions.push(result.definition);
            state.evaluation.requireRuntimeEntry(candidate.sourceId);
          }
          break;
        }
        case "memory":
          definitions.push(
            await compileMemoryDefinition(entry.source, { binding: binding!, loadNamespace }),
          );
          state.evaluation.requireRuntimeEntry(candidate.sourceId);
          break;
        case "sandbox":
          sandbox = await compileSandboxDefinition(input.manifest.agentRoot, entry.source, {
            binding: binding!,
            loadNamespace,
          });
          if (!sandbox.inheritsParent) state.evaluation.requireRuntimeEntry(candidate.sourceId);
          break;
        case "schedule": {
          const value =
            entry.source.sourceKind === "module"
              ? await loadModuleBackedDefinition({
                  binding: binding!,
                  kind: "schedule",
                  loadNamespace,
                  source: entry.source,
                })
              : entry.source.definition;
          if (isScheduleCollectionDefinition(value)) {
            for (const col of compileScheduleCollectionDefinitions(
              entry.source,
              value,
              input.manifest.agentId,
            )) {
              assertScheduleCollectionNameAvailable(scheduleCollections, col);
              scheduleCollections.push(col);
            }
            state.evaluation.requireRuntimeEntry(candidate.sourceId);
            break;
          }
          const schedule = compileScheduleDefinition(
            input.manifest.agentRoot,
            entry.source,
            value,
            options.owner,
          );
          schedules.push(schedule);
          if (schedule.sourceKind === "module" && schedule.hasRun) {
            state.evaluation.requireRuntimeEntry(candidate.sourceId);
          }
          break;
        }
        case "skill": {
          const result = await compileSkillSource(input.manifest.agentRoot, entry.source, options);
          if (result.kind === "skill") {
            assertSkillNameAvailable(result.definition);
            skills.push(result.definition);
          } else {
            definitions.push(withExtensionNamespace(result.definition, candidate.owner));
            state.evaluation.requireRuntimeEntry(candidate.sourceId);
          }
          break;
        }
        case "tool": {
          const result = await compileToolEntry(input.manifest.agentRoot, entry.source, {
            binding: binding!,
            loadNamespace,
          });
          if (result.kind === "disabled") {
            state.composed = disableComposedCandidate({
              allowUnmatched: canDisableToolWithoutSelectedSource(
                state,
                result.name,
                scheduleCollections,
              ),
              candidate,
              composed: state.composed,
            });
            delete state.bindings[candidate.sourceId];
            selectedSourceIds.delete(candidate.sourceId);
          } else if (result.kind === "tool") {
            tools.push(result.definition);
            if (result.definition.hasExecute)
              state.evaluation.requireRuntimeEntry(candidate.sourceId);
          } else if (result.kind === "dynamic") {
            definitions.push(withExtensionNamespace(result.definition, candidate.owner));
            state.evaluation.requireRuntimeEntry(candidate.sourceId);
          } else {
            assertNonExtensionSpecialTool(candidate as AgentModuleCandidate, "Web search");
            tools.push(result.definition);
          }
          break;
        }
      }
    }

    if (sandbox === undefined) {
      throw new Error(`Agent node "${input.nodeId}" has no selected sandbox source.`);
    }
    assertScheduleCollectionNamesDistinctFromSchedules(scheduleCollections, schedules);
    assertStaticConnectionOwnership({
      connectionNames: connections.map((c) => c.connectionName),
      subagentNames: state.projected.subagents
        .filter((s) => selectedSourceIds.has(s.candidate.sourceId))
        .map((s) => s.source.subagentId),
      toolNames: tools.map((t) => t.name),
    });
    assertSubscriptionSourceNamesDistinct({
      channelNames: subscribingChannelNames,
      connectionNames: connections
        .filter((c) => c.experimental_events === true)
        .map((c) => c.connectionName),
    });

    const channelRoutes = compileChannelRoutes(state, channels, this.diagnostics, input.nodeId);
    const extensionMounts = compileExtensionMounts(input.manifest, state.composed, input.nodePath);
    for (const mount of extensionMounts) state.evaluation.requireRuntimeEntry(mount.mountSourceId);
    return createCompiledAgentResources({
      agentRoot: input.manifest.agentRoot,
      appRoot: input.manifest.appRoot,
      bindings: state.evaluation.finalizeBindings(),
      channelRoutes,
      connections,
      definitions,
      diagnosticsSummary: summarizeCompilerDiagnostics(this.diagnostics),
      extensionMounts,
      instructions,
      sandbox,
      sandboxWorkspaces: input.manifest.sandboxWorkspaces.map((w) => ({
        logicalPath: w.logicalPath,
        rootEntries: [...w.rootEntries],
        sourceId: w.sourceId,
        sourcePath: w.sourcePath,
      })),
      scheduleCollections,
      schedules,
      skills,
      sourceComposition: state.composed.composition,
      tools,
    });
  }
}
