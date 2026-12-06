import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, posix, resolve } from "node:path";

import type {
  AgentDirectoryExtensionEntry,
  AgentExtensionSpec,
  AgentInstructionSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSpec,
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
import {
  projectDiscoverDiagnostic,
  summarizeCompilerDiagnostics,
  type CompilerDiagnostic,
} from "#compiler/diagnostics.js";
import { EXTENSION_COMPATIBILITY_MANIFEST_FILENAME } from "#compiler/extension-compatibility.js";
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
  projectResolvedExtensionMount,
  projectSelectedSources,
  qualifyExtensionContributionLogicalPath,
  type ProjectedAgentSources,
  type ProjectedResourceSource,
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
import { discoverAgent } from "#discover/discover-agent.js";
import { validateExtensionCompatibilityAtRoot } from "#discover/extensions.js";
import { SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS } from "#discover/filesystem.js";
import {
  createAgentSourceManifest,
  createLocalSubagentSourceRef,
  type AgentSourceManifest,
  type ResolvedExtensionMount,
} from "#discover/manifest.js";
import { createDiskProjectSource } from "#discover/project-source.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import { pruneAuthoredModuleCache } from "#internal/authored-module-cache.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import { readExtensionSourceRoot, readMountedExtensionConfig } from "#shared/extension-source.js";
import { INSTRUCTIONS_BRAND } from "#shared/instructions-definition.js";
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

const SPEC_CONTRIBUTION_FOLDERS = [
  "tools",
  "skills",
  "hooks",
  "connections",
  "channels",
  "schedules",
] as const;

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
  const compiler = new AgentGraphCompiler(
    {
      modelCatalog:
        options.modelCatalog ?? createCompiledRuntimeModelCatalogLoader(manifest.appRoot),
    },
    diagnostics,
    moduleGraph,
    devExt.liveLoaders,
  );
  const compiled = await compiler.compileRoot(devExt.manifest, devExt.candidates);
  void pruneAuthoredModuleCache();
  moduleGraph.warnIfBundledPerModule();
  return { manifest: compiled, moduleGraph };
}

const MOUNTED_EXTENSION_SYMBOL = Symbol.for("eve.mounted-extension");

function isSingleInstructionsDefinition(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Reflect.get(value, INSTRUCTIONS_BRAND) === true) return true;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || typeof record.content !== "string") return false;
  return keys.every(
    (key) =>
      key === "content" ||
      (key === "role" &&
        (record.role === undefined || record.role === "system" || record.role === "user")),
  );
}

function isMountedExtensionMarker(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, MOUNTED_EXTENSION_SYMBOL) === true
  );
}

function isDirectoryExtensionEntry(value: unknown): value is AgentDirectoryExtensionEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "root") === "string" &&
    !isMountedExtensionMarker(value)
  );
}

function isExtensionHandle(value: unknown): value is () => unknown {
  return typeof value === "function" && "config" in value && "schema" in value;
}

function resolveExtensionDeclarationPath(sourceRoot: string): string | undefined {
  for (const ext of SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS) {
    const candidate = join(sourceRoot, `extension${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export async function compileAgentSpec(
  spec: AgentSpec,
  options: {
    readonly agentRoot?: string;
    readonly diagnostics?: CompilerDiagnostic[];
    readonly extraModules?: readonly SpecExtraModule[];
    readonly modelCatalog?: ManifestCompileContext["modelCatalog"];
    readonly revision?: string;
    readonly sourcePrefix?: string;
  } = {},
): Promise<{
  readonly manifest: CompiledAgentManifest;
  readonly moduleMap: CompiledModuleMap;
}> {
  const appRoot = resolve(spec.appRoot ?? process.cwd());
  const agentRoot = options.agentRoot ?? `${appRoot}/agent`;
  const diagnostics = options.diagnostics ?? [];
  const revision = options.revision ?? `spec:${randomUUID()}`;
  const evaluationId = randomUUID();
  const liveLoadersByNode = new Map<
    string,
    Map<string, () => Promise<ProgrammaticModuleNamespace>>
  >();
  const setNodeLoader = (
    targetNodeId: string,
    sourceId: string,
    loader: () => Promise<ProgrammaticModuleNamespace>,
  ) => {
    let map = liveLoadersByNode.get(targetNodeId);
    if (map === undefined) {
      map = new Map();
      liveLoadersByNode.set(targetNodeId, map);
    }
    map.set(sourceId, loader);
  };
  const projectedByNode = new Map<string, ProjectedAgentSources>();

  const projectNode = async (
    nodeSpec: AgentNodeSpec,
    nodeId: string,
    nodePath: string,
  ): Promise<AgentSourceManifest> => {
    const resolvedExtensions: ResolvedExtensionMount[] = [];
    const manifest = createAgentSourceManifest({
      agentId: nodeSpec.name ?? "agent",
      agentRoot,
      appRoot,
      resolvedExtensions,
    });
    const candidates: AgentSourceCandidate[] = [];
    const resources: ProjectedResourceSource[] = [];
    const subagents: ProjectedSubagentSource[] = [];
    const registerModule = (
      target: AgentSourceCandidate[],
      targetNodeId: string,
      entry: {
        readonly exportName?: string;
        readonly layer: AgentSourceLayer;
        readonly loadNamespace: () => Promise<ProgrammaticModuleNamespace>;
        readonly logicalPath: string;
        readonly mountId?: string;
        readonly owner: AgentSourceOwner;
        readonly semanticRevision?: string;
        readonly sourceId: string;
      },
    ) => {
      setNodeLoader(targetNodeId, entry.sourceId, entry.loadNamespace);
      target.push(
        Object.freeze({
          backing: Object.freeze({
            kind: "programmatic" as const,
            ...(entry.mountId !== undefined && { mountId: entry.mountId }),
            moduleId: entry.logicalPath,
            registryId: `spec:${targetNodeId}`,
            revision,
            ...(entry.semanticRevision !== undefined && {
              semanticRevision: entry.semanticRevision,
            }),
          }),
          ...(entry.exportName !== undefined && { exportName: entry.exportName }),
          form: "direct" as const,
          layer: entry.layer,
          logicalPath: entry.logicalPath,
          nodeId: targetNodeId,
          owner: entry.owner,
          sourceId: entry.sourceId,
        }),
      );
    };
    const addValue = (
      logicalPath: string,
      value: unknown,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      prefix: string,
      mountId?: string,
    ) =>
      registerModule(candidates, nodeId, {
        layer,
        loadNamespace: async () => ({ default: value }),
        logicalPath,
        mountId,
        owner,
        sourceId: `${prefix}${logicalPath}`,
      });

    const addContribution = async (
      contrib: Pick<
        AgentNodeSpec,
        (typeof SPEC_CONTRIBUTION_FOLDERS)[number] | "instructions" | "subagents"
      >,
      layer: AgentSourceLayer,
      owner: AgentSourceOwner,
      namespace: string | undefined,
      prefix: string,
      mountId?: string,
    ) => {
      const qualify = (p: string) =>
        namespace === undefined ? p : qualifyExtensionContributionLogicalPath(p, namespace);
      if (contrib.instructions !== undefined) {
        const raw = contrib.instructions;
        const entries: ReadonlyArray<readonly [string, AgentInstructionSpec]> =
          typeof raw === "object" &&
          raw !== null &&
          !Array.isArray(raw) &&
          !isDynamicSentinel(raw) &&
          !isSingleInstructionsDefinition(raw)
            ? Object.entries(raw as Readonly<Record<string, AgentInstructionSpec>>).map(
                ([name, entry]) => [`instructions/${name}.ts`, entry] as const,
              )
            : (Array.isArray(raw) ? raw : [raw]).map(
                (entry: AgentInstructionSpec, i: number, a) => [
                  a.length === 1 ? "instructions.ts" : `instructions/${i}.ts`,
                  entry,
                ],
              );
        for (const [path, entry] of entries) {
          addValue(
            qualify(path),
            typeof entry === "string" ? defineInstructions({ content: entry }) : entry,
            layer,
            owner,
            prefix,
            mountId,
          );
        }
      }
      for (const folder of SPEC_CONTRIBUTION_FOLDERS) {
        for (const [name, raw] of Object.entries(contrib[folder] ?? {})) {
          addValue(
            qualify(`${folder}/${name}.ts`),
            folder === "skills" ? normalizeSkillSpec(raw) : raw,
            layer,
            owner,
            prefix,
            mountId,
          );
        }
      }
      for (const [subName, subSpec] of Object.entries(contrib.subagents ?? {})) {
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
            ? await projectNode(
                { ...subSpec.spec, name: subSpec.spec.name ?? qualifiedName },
                subNodeId,
                subNodePath,
              )
            : createAgentSourceManifest({ agentId: qualifiedName, agentRoot, appRoot });
        if (subSpec.kind !== "local") {
          const childCandidates: AgentSourceCandidate[] = [];
          const configSourceId = subSpec.kind === "remote" ? sourceId : `${sourceId}:config`;
          const loader = async () => ({
            default: subSpec.kind === "remote" ? subSpec.definition : subSpec.resolver,
          });
          registerModule(childCandidates, subNodeId, {
            layer,
            loadNamespace: loader,
            logicalPath: "agent.ts",
            owner,
            sourceId: configSourceId,
          });
          if (subSpec.kind === "remote") {
            setNodeLoader(nodeId, configSourceId, loader);
          }
          projectedByNode.set(subNodeId, {
            candidates: childCandidates,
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
      }
    };

    const appOwner: AgentSourceOwner = { kind: "application" };
    const appPrefix =
      nodeId === ROOT_COMPILED_AGENT_NODE_ID && options.sourcePrefix !== undefined
        ? options.sourcePrefix
        : `spec:${nodeId}:`;
    const rootHasExtraAgent =
      nodeId === ROOT_COMPILED_AGENT_NODE_ID &&
      (options.extraModules?.some((m) => canonicalSourceSlot(m.logicalPath) === "agent") ?? false);
    if (!rootHasExtraAgent) {
      addValue("agent.ts", toAgentConfigDefinition(nodeSpec), "application", appOwner, appPrefix);
    }
    if (nodeSpec.sandbox !== undefined) {
      registerModule(candidates, nodeId, {
        layer: "application",
        loadNamespace: async () => toSandboxNamespace(nodeSpec.sandbox!),
        logicalPath: "sandbox.ts",
        owner: appOwner,
        sourceId: `${appPrefix}sandbox.ts`,
      });
    }
    await addContribution(nodeSpec, "application", appOwner, undefined, appPrefix);
    if (nodeSpec.memory !== undefined) {
      if (
        typeof nodeSpec.memory === "object" &&
        nodeSpec.memory !== null &&
        !("provider" in nodeSpec.memory) &&
        !isDynamicSentinel(nodeSpec.memory)
      ) {
        for (const [slot, entry] of Object.entries(nodeSpec.memory)) {
          addValue(`memory/${slot}.ts`, entry, "application", appOwner, appPrefix);
        }
      } else {
        addValue("memory.ts", nodeSpec.memory, "application", appOwner, appPrefix);
      }
    }
    for (const [namespace, entry] of Object.entries(nodeSpec.extensions ?? {})) {
      const mountId = extensionMountId(nodePath, namespace);
      const explicitDir = isDirectoryExtensionEntry(entry) ? entry : undefined;
      const target: unknown = explicitDir !== undefined ? explicitDir.mount : entry;
      const stampedRoot = readExtensionSourceRoot(target);
      const sourceRoot = explicitDir?.root ?? stampedRoot;
      if (sourceRoot !== undefined) {
        const fsSource = createDiskProjectSource();
        const compatPath = join(sourceRoot, EXTENSION_COMPATIBILITY_MANIFEST_FILENAME);
        let externalDependencies: readonly string[] = [];
        if (stampedRoot !== undefined || existsSync(compatPath)) {
          const validated = await validateExtensionCompatibilityAtRoot({
            appRoot,
            packageName: namespace,
            source: fsSource,
            sourceRoot,
          });
          for (const d of validated.diagnostics) {
            diagnostics.push(projectDiscoverDiagnostic(d, sourceRoot));
          }
          const firstError = validated.diagnostics.find((d) => d.severity === "error");
          if (firstError !== undefined) throw new Error(firstError.message);
          externalDependencies = validated.externalDependencies;
        }
        const discovered = await discoverAgent({
          agentRoot: sourceRoot,
          appRoot: sourceRoot,
          role: "extension",
        });
        for (const d of discovered.diagnostics) {
          diagnostics.push(projectDiscoverDiagnostic(d, sourceRoot));
        }
        const firstError = discovered.diagnostics.find((d) => d.severity === "error");
        if (firstError !== undefined) throw new Error(firstError.message);

        const declarationSourceId = `${appPrefix}extensions/${namespace}.ts`;
        const declarationPath = resolveExtensionDeclarationPath(sourceRoot);
        const mountedConfig = readMountedExtensionConfig(target);
        const resolvedMount: ResolvedExtensionMount = {
          externalDependencies,
          manifest: discovered.manifest,
          namespace,
          packageName: `extension:${namespace}`,
          packageRoot: sourceRoot,
          programmaticDeclaration: {
            config: (mountedConfig ?? {}) as import("#shared/json.js").JsonObject,
            entryPath: declarationPath ?? sourceRoot,
            importSpecifier: sourceRoot,
            ...(declarationPath !== undefined && { inlineMount: true }),
            logicalPath: `extensions/${namespace}.ts`,
            sourceId: declarationSourceId,
          },
          sourceRoot,
          specifier: sourceRoot,
        };
        manifest.resolvedExtensions.push(resolvedMount);
        projectResolvedExtensionMount({
          candidates,
          externalDependencies: [],
          mount: resolvedMount,
          nodeId,
          nodePath,
          resources,
          subagents,
        });
        registerModule(candidates, nodeId, {
          layer: "application",
          loadNamespace: async () => ({ default: target ?? {} }),
          logicalPath: `extensions/${namespace}.ts`,
          owner: appOwner,
          sourceId: declarationSourceId,
        });
        continue;
      }
      if (isMountedExtensionMarker(target) || isExtensionHandle(target)) {
        throw new Error(
          `Extension "${namespace}" was mounted without a discoverable extension directory. ` +
            "Import a built extension package (stamped by `eve extension build`), pass `{ root, mount }` for an unbuilt local extension directory, or pass an inline extension object.",
        );
      }
      await addContribution(
        entry as AgentExtensionSpec,
        "extension-package",
        { kind: "extension", mountId, namespace, packageName: `extension:${namespace}` },
        namespace,
        `spec:${nodeId}:ext:${namespace}:`,
        mountId,
      );
    }
    if (nodeId === ROOT_COMPILED_AGENT_NODE_ID) {
      for (const mod of options.extraModules ?? []) {
        registerModule(candidates, nodeId, {
          ...mod,
          layer: "application",
          owner: appOwner,
          sourceId: `${appPrefix}${mod.logicalPath}`,
        });
      }
    }

    projectedByNode.set(nodeId, { candidates, resources, subagents });
    return manifest;
  };

  const rootManifest = await projectNode(spec.root, ROOT_COMPILED_AGENT_NODE_ID, "");
  const compiler = new AgentGraphCompiler(
    { modelCatalog: options.modelCatalog ?? createCompiledRuntimeModelCatalogLoader(appRoot) },
    diagnostics,
    undefined,
    new Map(),
    projectedByNode,
    liveLoadersByNode,
    evaluationId,
  );
  const manifest = await compiler.compileRoot(rootManifest);
  return { manifest, moduleMap: await compiler.collectRuntimeModuleMap(manifest) };
}

function normalizeSkillSpec(raw: unknown): unknown {
  if (isDynamicSentinel(raw) || (typeof raw === "object" && raw !== null && SKILL_BRAND in raw)) {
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
}

function toAgentConfigDefinition(spec: AgentNodeSpec) {
  const experimental =
    spec.experimental !== undefined || spec.workflow !== undefined
      ? { ...spec.experimental, ...(spec.workflow !== undefined && { workflow: spec.workflow }) }
      : undefined;
  return defineAgent({
    ...(spec.approval !== undefined && { approval: spec.approval }),
    ...(spec.build !== undefined && { build: spec.build }),
    ...(spec.compaction !== undefined && { compaction: spec.compaction }),
    ...(spec.defaultTools !== undefined && { defaultTools: spec.defaultTools }),
    ...(spec.description !== undefined && { description: spec.description }),
    ...(experimental !== undefined && { experimental }),
    ...(spec.limits !== undefined && { limits: spec.limits }),
    model: spec.model,
    ...(spec.modelContextWindowTokens !== undefined && {
      modelContextWindowTokens: spec.modelContextWindowTokens,
    }),
    ...(spec.reasoning !== undefined && { reasoning: spec.reasoning }),
    ...(spec.tool !== undefined && { tool: spec.tool }),
  } as Parameters<typeof defineAgent>[0]);
}

function toSandboxNamespace(sandbox: AgentSandboxSpec): ProgrammaticModuleNamespace {
  if (isSandboxEnvironment(sandbox)) {
    return { default: defineSandbox(() => sandbox.open()), environment: sandbox };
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
  private readonly liveLoadersByNode:
    | ReadonlyMap<string, ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>>
    | undefined;
  private readonly evaluationsByNode = new Map<string, NodeModuleEvaluationContext>();
  private readonly mounts = new Map<string, ExtensionCompileMount>();
  private readonly evaluationId: string;

  constructor(
    context: ManifestCompileContext,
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
    this.context = context;
    this.diagnostics = diagnostics;
    this.moduleGraph = moduleGraph;
    this.liveLoaders = liveLoaders;
    this.projectedByNode = projectedByNode;
    this.liveLoadersByNode = liveLoadersByNode;
    this.evaluationId = evaluationId;
  }

  async compileRoot(
    manifest: AgentSourceManifest,
    developmentExtensionCandidates?: readonly AgentModuleCandidate[],
  ): Promise<CompiledAgentManifest> {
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
    const root = await this.compileLocalNode(
      rootInput,
      rootPhaseOne,
      rootPhaseOne.selectedConfig.definition,
    );
    const diagnosticsSummary = summarizeCompilerDiagnostics(this.diagnostics);
    return createCompiledAgentManifest({
      ...root.manifest,
      diagnosticsSummary,
      subagents: withDiagnosticsSummary(root.descendants, diagnosticsSummary),
    });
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
      if (evaluation === undefined) {
        throw new Error(`Missing evaluation context for node "${scope.nodeId}".`);
      }
      const modules: Record<string, ProgrammaticModuleNamespace> = {};
      for (const { sourceId } of scope.modules) {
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
        state.bindings[source.sourceId] = phaseOne.selectedConfig.binding;
        this.evaluationsByNode.get(input.nodeId)?.setBindings(state.bindings);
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
      this.liveLoadersByNode?.get(input.nodeId) ?? this.liveLoaders,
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
            if (
              result.definition.experimental_webhooks !== undefined &&
              input.nodeId !== ROOT_COMPILED_AGENT_NODE_ID
            ) {
              throw new Error("experimental.webhooks currently requires a root-agent connection.");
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
        .filter(
          (c) =>
            c.experimental_events === true || c.experimental_webhooks?.hasSubscriptions === true,
        )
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
