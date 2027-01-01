import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix as pathPosix,
  relative,
  resolve,
} from "node:path";

import {
  EMPTY_MODEL_METADATA,
  resolveRuntimeCompilerArtifactPaths,
  type RuntimeCompilerArtifactPaths,
} from "#agent-config/artifact-paths.js";
import { resolveChannelsFromConfig, toChannelRouteDescriptors } from "#agent-config/channels.js";
import { createCompiledChannelRoutePlan } from "#agent-config/channel-route-plan.js";
import {
  projectDiscoverDiagnostic,
  summarizeCompilerDiagnostics,
  type CompilerDiagnostic,
} from "#agent-config/diagnostics.js";
import { extractSandboxProviderName, isParentSandboxConfig } from "#agent-config/sandbox.js";
import { resolveInlineScheduleCollections } from "#agent-config/schedules.js";
import { resolveSchedulesFromConfig } from "#agent-config/schedules-config.js";
import type { InlineExtensionSpec, RuntimeAgentDefinition } from "#agent-config/types.js";
import {
  assembleNodeConfig,
  encodeStaticSkillPackage,
  staticResourceKey,
  type SlotEntryRef,
  type StaticNodeSlotMap,
} from "#compiler/assemble-agent-config.js";
import {
  prepareDevelopmentExtensions,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import {
  compileExtensionMounts,
  createExtensionCompileMounts,
} from "#compiler/extension-mounts.js";
import {
  createCompiledBindingNamespaceLoader,
  resolveExtensionBindingMountId,
  type ExtensionCompileMount,
} from "#compiler/load-binding-namespace.js";
import {
  listApplicationModulePaths,
  projectAgentSources,
  projectSelectedSources,
} from "#compiler/project-sources.js";
import {
  canonicalSourceSlot,
  composeAgentModuleCandidates,
  createAgentModuleBinding,
  isAgentModuleCandidate,
  type AgentSourceDescriptor,
  type AgentSourceOwner,
  type CompiledModuleBinding,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import { createStaticAgentEntrySource } from "#compiler/static-agent-entry.js";
import {
  materializeWorkspaceResources,
  type MaterializableNodeSkill,
} from "#compiler/workspace-resources.js";
import { workspaceSubagentName } from "#definitions/authoring/workspace-agent.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { validateExtensionCompatibilityAtRoot } from "#discover/extensions.js";
import {
  normalizeLogicalPath,
  SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS,
} from "#discover/filesystem.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { resolveDiscoveryProject, type ResolvedDiscoveryProject } from "#discover/project.js";
import { createDiskProjectSource, type ProjectSource } from "#discover/project-source.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { createFrameworkModuleCandidates } from "#framework/sources/registry.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import { findEveProjectContext } from "#internal/project-context.js";
import type { ModelMetadata } from "#models/catalog.js";
import { createCompiledRuntimeModelCatalogLoader } from "#services/model-catalog-loader.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import { EXTENSION_COMPATIBILITY_MANIFEST_FILENAME } from "#shared/extension-compatibility.js";
import { readMountedExtensionConfig } from "#shared/extension-source.js";
import {
  createCompiledSubagentNodeId,
  deriveResourceRootEntries,
  disabledToolNames,
  toolNameFromLogicalPath,
  type ExtensionMountMetadata,
  type HostBuildMetadata,
  type HostNodeMetadata,
  type HostRemoteAgentMetadata,
  type HostSubagentMetadata,
} from "#shared/host-metadata.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import { isDisabledToolSentinel } from "#tools/definition.js";

export interface CompilerArtifactLocations {
  readonly publishedRoot: string;
  readonly writeRoot: string;
}

export interface BuildManifestResult {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly diagnostics: CompilerDiagnostic[];
  readonly hostMetadata: HostBuildMetadata;
  readonly metadata: CompileMetadata;
  readonly modelMetadata: ModelMetadata;
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly paths: RuntimeCompilerArtifactPaths;
  readonly project: ResolvedDiscoveryProject;
  readonly staticResources: Readonly<Record<string, unknown>>;
}

export interface LoadedDirectoryAgentConfig {
  readonly appRoot: string;
  readonly config: RuntimeAgentDefinition;
  readonly hostMetadata: HostBuildMetadata;
  readonly id: string;
  readonly name: string;
}

interface BuildManifestOptions {
  readonly artifactLocations?: CompilerArtifactLocations;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly source?: ProjectSource;
  readonly startPath?: string;
  readonly writeToDisk?: boolean;
}

export class BuildManifestError extends Error {
  readonly result: BuildManifestResult;
  private constructor(result: BuildManifestResult, message: string) {
    super(message);
    this.name = "BuildManifestError";
    this.result = result;
  }
  static fromDurableArtifacts(result: BuildManifestResult): BuildManifestError {
    const [summary, ...lines] = formatDiagnostics(result.diagnostics);
    return new BuildManifestError(
      result,
      [summary, `Diagnostics artifact: ${result.paths.diagnosticsPath}`, ...lines].join("\n"),
    );
  }
  static fromTransientArtifacts(result: BuildManifestResult): BuildManifestError {
    return new BuildManifestError(result, formatDiagnostics(result.diagnostics).join("\n"));
  }
}

interface ParentScanScope {
  readonly agentName?: string;
  readonly bindings: Readonly<Record<string, CompiledModuleBinding>>;
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly externalDependencies?: readonly string[];
  readonly liveLoaders?: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>;
  readonly mountId?: string;
  readonly mounts: ReadonlyMap<string, ExtensionCompileMount>;
  readonly mountSourceIds: ReadonlyMap<string, string>;
  readonly owner: AgentSourceOwner;
}

const slugOf = (p: string): string => basename(p, extname(p));
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

async function hashSandboxDirectoryFiles(
  rootDir: string,
  hash: ReturnType<typeof createHash>,
  relDir = "",
): Promise<void> {
  const entries = (
    await readdir(relDir === "" ? rootDir : join(rootDir, relDir), { withFileTypes: true }).catch(
      () => [],
    )
  ).sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (relDir === "" && entry.name === "workspace") continue;
    const relPath = relDir === "" ? entry.name : pathPosix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      await hashSandboxDirectoryFiles(rootDir, hash, relPath);
    } else if (entry.isFile()) {
      hash
        .update(relPath)
        .update("\0")
        .update(await readFile(join(rootDir, relPath)))
        .update("\0");
    }
  }
}

async function computeSandboxRevisionHash(input: {
  readonly bindings: Readonly<Record<string, CompiledModuleBinding>>;
  readonly configSourceId?: string;
  readonly sandbox: RuntimeAgentDefinition["sandbox"];
  readonly sandboxSourceId?: string;
}): Promise<string | undefined> {
  if (input.sandbox === undefined || isParentSandboxConfig(input.sandbox)) return undefined;
  const sourceId = input.sandboxSourceId ?? input.configSourceId;
  const binding = sourceId !== undefined ? input.bindings[sourceId] : undefined;
  if (binding === undefined) return undefined;
  const hash = createHash("sha256").update(
    input.sandboxSourceId !== undefined ? "sandbox-source\0" : "sandbox-config\0",
  );
  if (binding.backing.kind === "programmatic") {
    hash.update(binding.backing.semanticRevision ?? binding.backing.revision);
  } else {
    hash.update(await readFile(binding.backing.sourcePath));
    if (
      input.sandboxSourceId !== undefined &&
      basename(dirname(binding.backing.sourcePath)) === "sandbox"
    ) {
      hash.update("\0sandbox-dir\0");
      await hashSandboxDirectoryFiles(dirname(binding.backing.sourcePath), hash);
    }
  }
  return hash.digest("hex");
}

const isOutsideRoot = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
};

export async function readSkillPackageFiles(
  rootPath: string,
  relDir = "",
  options?: {
    readonly canonicalAppRoot?: string;
    readonly visitedDirs?: ReadonlySet<string>;
  },
): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const currentDir = relDir === "" ? rootPath : join(rootPath, relDir);
  const canonicalCurrent = await realpath(currentDir).catch(() => currentDir);
  const boundaryRoot = options?.canonicalAppRoot;
  if (
    relDir === "" &&
    boundaryRoot !== undefined &&
    isOutsideRoot(boundaryRoot, canonicalCurrent)
  ) {
    throw new Error(`Skill package symlink "${rootPath}" resolves outside the application root.`);
  }
  const visitedDirs = new Set(options?.visitedDirs ?? [canonicalCurrent]);
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const relPath = relDir === "" ? entry.name : pathPosix.join(relDir, entry.name);
    const fullPath = join(rootPath, relPath);
    if (entry.isDirectory()) {
      const canonicalChild = await realpath(fullPath).catch(() => fullPath);
      if (boundaryRoot !== undefined && isOutsideRoot(boundaryRoot, canonicalChild)) {
        throw new Error(
          `Skill package symlink "${fullPath}" resolves outside the application root.`,
        );
      }
      if (visitedDirs.has(canonicalChild)) continue;
      const nextVisited = new Set(visitedDirs);
      nextVisited.add(canonicalChild);
      Object.assign(
        out,
        await readSkillPackageFiles(rootPath, relPath, {
          canonicalAppRoot: boundaryRoot,
          visitedDirs: nextVisited,
        }),
      );
    } else if (entry.isFile() && relPath.toLowerCase() !== "skill.md") {
      out[relPath] = new Uint8Array(await readFile(fullPath));
    } else if (entry.isSymbolicLink()) {
      const target = await realpath(fullPath).catch(() => undefined);
      if (target === undefined) continue;
      if (boundaryRoot !== undefined && isOutsideRoot(boundaryRoot, target)) {
        throw new Error(
          `Skill package symlink "${fullPath}" resolves outside the application root.`,
        );
      }
      const targetStat = await stat(target).catch(() => undefined);
      if (targetStat?.isDirectory()) {
        if (visitedDirs.has(target)) continue;
        const nextVisited = new Set(visitedDirs);
        nextVisited.add(target);
        Object.assign(
          out,
          await readSkillPackageFiles(rootPath, relPath, {
            canonicalAppRoot: boundaryRoot,
            visitedDirs: nextVisited,
          }),
        );
      } else if (targetStat?.isFile() && relPath.toLowerCase() !== "skill.md") {
        out[relPath] = new Uint8Array(await readFile(target));
      }
    }
  }
  return out;
}

function isPlainStaticJsonValue(value: unknown, seen = new Set<unknown>()): boolean {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every((e) => isPlainStaticJsonValue(e, seen));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(value).some((s) => s !== Symbol.for("eve.defined-agent"))) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every((v) =>
    isPlainStaticJsonValue(v, seen),
  );
}

function formatDiagnostics(diagnostics: readonly CompilerDiagnostic[]): string[] {
  const summary = summarizeCompilerDiagnostics(diagnostics);
  return [
    `Discovery failed with ${summary.errors} error(s) and ${summary.warnings} warning(s).`,
    "Discovery diagnostics:",
    ...diagnostics.flatMap((d) => [
      `- ${d.severity === "error" ? "Error" : "Warning"}: ${d.message}`,
      `  source: ${d.sources.map((s) => s.sourcePath ?? s.logicalPath ?? s.sourceId ?? s.nodeId).join(", ")}`,
    ]),
  ];
}

export function createCompileMetadata(input: {
  readonly agentEntrySource: string;
  readonly appRoot: string;
  readonly diagnosticsArtifactJson: string;
  readonly diagnosticsSummary: DiscoverDiagnosticsSummary;
  readonly discoveryManifestJson: string;
  readonly paths: RuntimeCompilerArtifactPaths;
}): CompileMetadata {
  const generator = resolveInstalledPackageInfo();
  const rel = (t: string) => normalizeLogicalPath(relative(resolve(input.appRoot), t));
  const [entryHash, manifestHash, diagHash] = [
    sha256(input.agentEntrySource),
    sha256(input.discoveryManifestJson),
    sha256(input.diagnosticsArtifactJson),
  ];
  return {
    bundleFormatVersion: BUNDLE_FORMAT_VERSION,
    compile: { agentEntry: { path: rel(input.paths.agentEntryPath), sha256: entryHash } },
    discovery: {
      diagnostics: { path: rel(input.paths.diagnosticsPath), sha256: diagHash },
      manifest: { path: rel(input.paths.discoveryManifestPath), sha256: manifestHash },
      sourceGraphHash: sha256(`${entryHash}:${manifestHash}:${diagHash}`),
      summary: input.diagnosticsSummary,
    },
    generator: { name: generator.name, version: generator.version },
    kind: COMPILE_METADATA_KIND,
    status: input.diagnosticsSummary.errors > 0 ? "failed" : "ready",
    version: COMPILE_METADATA_VERSION,
  };
}

async function resolveWorkspaceSubagentDescription(
  exportedValue: import("#definitions/authoring/remote-agent.js").RemoteAgentDefinition,
  wsName: string,
  sub: { readonly logicalPath: string; readonly rootPath: string },
) {
  const ctx = await findEveProjectContext(sub.rootPath);
  if (ctx?.kind !== "workspace-member") {
    throw new Error(
      `Workspace subagent "${sub.logicalPath}" must be authored by an agent workspace member.`,
    );
  }
  const member = ctx.workspace.members.find((c) => c.name === wsName);
  if (member === undefined) {
    throw new Error(
      `Workspace subagent "${sub.logicalPath}" targets unknown workspace member ${JSON.stringify(wsName)}.`,
    );
  }
  if (exportedValue.description.trim().length > 0) return exportedValue;
  const peerProject = await resolveDiscoveryProject(member.appRoot);
  const peer = await discoverAgent({
    agentRoot: peerProject.agentRoot,
    appRoot: peerProject.appRoot,
  });
  const configSource = peer.manifest.configModule;
  if (configSource === undefined) {
    throw new Error(`Workspace member ${JSON.stringify(wsName)} has no agent config module.`);
  }
  const peerNs = await createCompiledBindingNamespaceLoader({
    appRoot: peerProject.appRoot,
    bindings: {
      [configSource.sourceId]: {
        backing: {
          externalDependencies: [],
          kind: "filesystem",
          sourcePath: `${peerProject.agentRoot}/${configSource.logicalPath}`,
        },
        logicalPath: configSource.logicalPath,
        owner: { kind: "application" },
      },
    },
  })(configSource.sourceId);
  const peerDesc = (peerNs.default as { readonly description?: unknown } | undefined)?.description;
  if (typeof peerDesc !== "string" || peerDesc.trim().length === 0) {
    throw new Error(
      `Workspace member ${JSON.stringify(wsName)} must define a non-empty description.`,
    );
  }
  return { ...exportedValue, description: peerDesc };
}

async function scanAgentManifest(input: {
  readonly appRoot: string;
  readonly cacheBust?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly diagnostics: CompilerDiagnostic[];
  readonly includeFrameworkDefaults?: boolean;
  readonly initialParent?: ParentScanScope;
  readonly manifest: AgentSourceManifest;
  readonly parentModel?: RuntimeAgentDefinition["model"];
}) {
  const moduleGraph = createAuthoredModuleGraph(listApplicationModulePaths(input.manifest), {
    appRoot: input.appRoot,
    ...(input.cacheBust !== undefined && { cacheBust: input.cacheBust }),
  });
  const includeFrameworkDefaults = input.includeFrameworkDefaults !== false;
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
    inheritedModel?: RuntimeAgentDefinition["model"],
  ): Promise<RuntimeAgentDefinition> => {
    const devExt =
      isRoot && input.developmentExtensions !== undefined
        ? await prepareDevelopmentExtensions({
            diagnostics: input.diagnostics,
            manifest: rawManifest,
            nodeId,
            selection: input.developmentExtensions,
          })
        : undefined;
    const manifest = devExt?.manifest ?? rawManifest;
    const inheritedExternals = parent?.externalDependencies ?? [];
    const projected = projectAgentSources({
      externalDependencies: inheritedExternals,
      ...(parent !== undefined && {
        ...definedFields({ extensionScope: parent.extensionScope, mountId: parent.mountId }),
        layer: parent.owner.kind === "extension" ? "extension-package" : "application",
        owner: parent.owner,
      }),
      manifest,
      nodeId,
      nodePath,
    });
    const composed = composeAgentModuleCandidates([
      ...projected.candidates,
      ...(devExt?.candidates ?? []),
      ...(includeFrameworkDefaults ? createFrameworkModuleCandidates({ isRoot, nodeId }) : []),
    ]);
    const selected = projectSelectedSources({
      candidates: composed.selected.values(),
      resources: projected.resources,
    });
    const bindings: Record<string, CompiledModuleBinding> = {};
    const descriptorById: Record<string, AgentSourceDescriptor> = {};
    const ownMounts = createExtensionCompileMounts(manifest, nodePath);
    const mounts = new Map([...(parent?.mounts ?? []), ...ownMounts.mounts]);
    const mountSourceIds = new Map([...(parent?.mountSourceIds ?? []), ...ownMounts.sourceIds]);
    const liveLoaders =
      devExt !== undefined || parent?.liveLoaders !== undefined
        ? new Map([...(parent?.liveLoaders ?? []), ...(devExt?.liveLoaders ?? [])])
        : undefined;
    const loadNamespace = createCompiledBindingNamespaceLoader({
      appRoot: input.appRoot,
      ...(input.cacheBust !== undefined && { evaluationId: input.cacheBust }),
      graph: moduleGraph,
      ...(liveLoaders !== undefined && { liveLoaders }),
      mounts,
      mountSourceId: (b) => mountSourceIds.get(resolveExtensionBindingMountId(b) ?? ""),
      resolveBinding: (id) => bindings[id] ?? parent?.bindings[id],
    });
    const extensionMounts = compileExtensionMounts(manifest, composed, nodePath);
    allMounts.push(...extensionMounts);

    const mountExternals = extensionMounts.flatMap((m) => m.externalDependencies);
    const baseExternals = [...new Set([...inheritedExternals, ...mountExternals])];
    const configCandidate = composed.selected.get("agent");
    let configExternals: readonly string[] = [];
    if (configCandidate !== undefined && isAgentModuleCandidate(configCandidate)) {
      const configBinding = createAgentModuleBinding(configCandidate);
      const configBacking =
        configBinding.backing.kind === "filesystem" && mountExternals.length > 0
          ? {
              ...configBinding.backing,
              externalDependencies: [
                ...new Set([...configBinding.backing.externalDependencies, ...mountExternals]),
              ],
            }
          : configBinding.backing;
      bindings[configCandidate.sourceId] = {
        ...configBinding,
        backing: configBacking,
        usage: { compile: true, runtimeEntry: true },
      };
      const configNs = await loadNamespace(configCandidate.sourceId);
      const rawExternals = (
        configNs.default as
          | { readonly build?: { readonly externalDependencies?: unknown } }
          | undefined
      )?.build?.externalDependencies;
      if (Array.isArray(rawExternals)) {
        configExternals = rawExternals.filter(
          (d): d is string => typeof d === "string" && d.length > 0,
        );
      }
    }
    const extraExternals = [...new Set([...mountExternals, ...configExternals])];
    const effectiveNodeExternals = [...new Set([...baseExternals, ...configExternals])];
    for (const d of effectiveNodeExternals) allExternals.add(d);
    for (const c of composed.selected.values()) {
      if (isAgentModuleCandidate(c)) {
        const binding = createAgentModuleBinding(c);
        const backing =
          binding.backing.kind === "filesystem" && extraExternals.length > 0
            ? {
                ...binding.backing,
                externalDependencies: [
                  ...new Set([...binding.backing.externalDependencies, ...extraExternals]),
                ],
              }
            : binding.backing;
        descriptorById[c.sourceId] = backing === c.backing ? c : { ...c, backing };
        bindings[c.sourceId] = {
          ...binding,
          backing,
          usage: { compile: true, runtimeEntry: true },
        };
      } else {
        descriptorById[c.sourceId] = c;
      }
    }

    const markStatic = (sourceId: string, value: unknown) => {
      staticResources[staticResourceKey(nodeId, sourceId)] = value;
      const binding = bindings[sourceId];
      if (binding !== undefined)
        bindings[sourceId] = { ...binding, usage: { compile: true, runtimeEntry: false } };
    };
    const loaded = new Map<string, ProgrammaticModuleNamespace>();
    const nodeSkills: MaterializableNodeSkill[] = [];
    const instructions: StaticNodeSlotMap["instructions"][number][] = [];
    const tools: Record<string, string> = {};
    const frameworkDefaultTools: Array<readonly [string, string]> = [];
    const channels: Record<string, string> = {};
    const connections: Record<string, string> = {};
    const hooks: Record<string, string> = {};
    const memory: Record<string, string> = {};
    const schedules: Record<string, SlotEntryRef> = {};
    const skills: Record<string, SlotEntryRef> = {};
    let configSourceId: string | undefined;
    let sandboxSourceId: string | undefined;

    for (const item of selected) {
      if (item.candidate.backing.kind === "resource") {
        if (item.kind === "instructions" && item.source.sourceKind === "markdown") {
          markStatic(item.source.sourceId, item.source.definition);
          instructions.push({
            kind: "static",
            slot: canonicalSourceSlot(item.source.logicalPath),
            sourceId: item.source.sourceId,
          });
        } else if (item.kind === "schedule" && item.source.sourceKind === "markdown") {
          markStatic(item.source.sourceId, item.source.definition);
          schedules[slugOf(item.source.logicalPath)] = {
            kind: "static",
            sourceId: item.source.sourceId,
          };
        } else if (item.kind === "skill" && item.source.sourceKind === "markdown") {
          const slug = slugOf(item.source.logicalPath);
          markStatic(item.source.sourceId, item.source.definition);
          skills[slug] = { kind: "static", sourceId: item.source.sourceId };
          nodeSkills.push({
            content: item.source.definition.content,
            description: item.source.definition.description,
            name: slug,
            sourceKind: "markdown",
          });
        } else if (item.kind === "skill" && item.source.sourceKind === "skill-package") {
          const s = item.source;
          const authorizedRoot =
            item.candidate.owner.kind === "extension"
              ? (mounts.get(item.candidate.owner.mountId)?.sourceRoot ?? input.appRoot)
              : input.appRoot;
          const canonicalBoundary = await realpath(authorizedRoot).catch(() => authorizedRoot);
          const files = await readSkillPackageFiles(s.rootPath, "", {
            canonicalAppRoot: canonicalBoundary,
          });
          const pkg: NamedSkillDefinition = definedFields({
            content: s.content,
            deferred: s.deferred,
            description: s.description,
            files: Object.keys(files).length > 0 ? files : undefined,
            license: s.license,
            metadata: s.metadata,
            name: s.name,
          });
          markStatic(s.sourceId, encodeStaticSkillPackage(pkg));
          skills[s.name] = { kind: "static", sourceId: s.sourceId };
          nodeSkills.push({
            boundaryRoot: canonicalBoundary,
            content: s.content,
            description: s.description,
            name: s.name,
            rootPath: s.rootPath,
            sourceKind: "skill-package",
          });
        }
        continue;
      }
      const ns = await loadNamespace(item.source.sourceId);
      const resolvedNs =
        item.kind === "channel" && typeof ns.default === "function"
          ? { ...ns, default: await (ns.default as () => Promise<unknown>)() }
          : ns;
      loaded.set(item.source.sourceId, resolvedNs);
      const slug = slugOf(item.source.logicalPath);
      if (item.kind === "config") {
        configSourceId = item.source.sourceId;
        if (
          typeof ns.default === "object" &&
          ns.default !== null &&
          !Array.isArray(ns.default) &&
          isPlainStaticJsonValue(ns.default)
        ) {
          markStatic(item.source.sourceId, ns.default);
        }
      } else if (item.kind === "instructions") {
        const def = ns.default;
        const staticInstr =
          typeof def === "string"
            ? { content: def, role: "system" as const }
            : !isDynamicSentinel(def) &&
                typeof def === "object" &&
                def !== null &&
                typeof (def as { readonly content?: unknown }).content === "string"
              ? {
                  content: (def as { readonly content: string }).content,
                  role:
                    (def as { readonly role?: unknown }).role === "user"
                      ? ("user" as const)
                      : ("system" as const),
                }
              : undefined;
        if (staticInstr !== undefined) markStatic(item.source.sourceId, staticInstr);
        instructions.push({
          kind: staticInstr !== undefined ? "static" : "module",
          slot: canonicalSourceSlot(item.source.logicalPath),
          sourceId: item.source.sourceId,
        });
      } else if (item.kind === "tool") {
        const toolExport = ns.default;
        if (
          !isDynamicSentinel(toolExport) &&
          !isDisabledToolSentinel(toolExport) &&
          (typeof toolExport !== "object" || toolExport === null || Array.isArray(toolExport))
        ) {
          input.diagnostics.push({
            code: "compile/invalid-tool-definition",
            message: `Expected the tool export "default" from "${item.source.logicalPath}" to match the public eve shape.`,
            severity: "error",
            sources: [
              {
                nodeId,
                sourcePath:
                  item.candidate.backing.kind === "filesystem"
                    ? item.candidate.backing.sourcePath
                    : item.source.logicalPath,
              },
            ],
          });
          continue;
        }
        const toolName = toolNameFromLogicalPath(item.source.logicalPath);
        tools[toolName] = item.source.sourceId;
        if (item.candidate.owner.kind === "framework")
          frameworkDefaultTools.push([toolName, item.source.sourceId]);
      } else if (item.kind === "channel") channels[slug] = item.source.sourceId;
      else if (item.kind === "connection")
        connections[item.source.connectionName] = item.source.sourceId;
      else if (item.kind === "hook") hooks[slug] = item.source.sourceId;
      else if (item.kind === "memory") memory[slug] = item.source.sourceId;
      else if (item.kind === "schedule")
        schedules[slug] = { kind: "module", sourceId: item.source.sourceId };
      else if (item.kind === "skill") {
        skills[slug] = { kind: "module", sourceId: item.source.sourceId };
        const skillExport = ns.default;
        if (
          !isDynamicSentinel(skillExport) &&
          typeof skillExport === "object" &&
          skillExport !== null
        ) {
          const rec = skillExport as Partial<NamedSkillDefinition>;
          if (typeof rec.description === "string") {
            nodeSkills.push(
              definedFields<MaterializableNodeSkill>({
                content: rec.content ?? "",
                description: rec.description,
                files: rec.files,
                license: rec.license,
                metadata: rec.metadata,
                name: typeof rec.name === "string" && rec.name.length > 0 ? rec.name : slug,
                sourceKind: "module",
              }),
            );
          }
        }
      } else if (item.kind === "sandbox") sandboxSourceId = item.source.sourceId;
    }

    const configValue = configSourceId
      ? (loaded.get(configSourceId)?.default as Partial<RuntimeAgentDefinition> | undefined)
      : undefined;
    const effectiveModel = configValue?.model ?? inheritedModel;
    if (configValue?.defaultTools === false) {
      for (const [slug, sourceId] of frameworkDefaultTools) {
        if (tools[slug] === sourceId) {
          delete tools[slug];
          delete bindings[sourceId];
        }
      }
    }
    if (configValue?.tool === false) {
      const defaultAgentSourceId = frameworkDefaultTools.find(([slug]) => slug === "agent")?.[1];
      if (defaultAgentSourceId !== undefined && tools.agent === defaultAgentSourceId) {
        delete tools.agent;
        delete bindings[defaultAgentSourceId];
      }
    }
    const orderedTools: Record<string, string> = {};
    for (const [slug] of frameworkDefaultTools)
      if (slug !== "agent" && slug in tools) orderedTools[slug] = tools[slug]!;
    if ("agent" in tools && frameworkDefaultTools.some(([slug]) => slug === "agent"))
      orderedTools.agent = tools.agent!;
    for (const [slug, sourceId] of Object.entries(tools))
      if (!(slug in orderedTools)) orderedTools[slug] = sourceId;

    const subSlots: Record<
      string,
      | { readonly kind: "node"; readonly nodeId: string }
      | { readonly kind: "module"; readonly sourceId: string }
    > = {};
    const remoteAgents: HostRemoteAgentMetadata[] = [];
    for (const sub of projected.subagents) {
      const childId = createCompiledSubagentNodeId(nodeId, sub.source.sourceId);
      if (sub.source.entryPath !== sub.source.rootPath) {
        const b: CompiledModuleBinding = {
          backing: {
            externalDependencies: effectiveNodeExternals,
            kind: "filesystem",
            sourcePath: sub.source.entryPath,
          },
          logicalPath: sub.source.logicalPath,
          owner: sub.owner,
          usage: { compile: true, runtimeEntry: true },
        };
        bindings[sub.source.sourceId] = b;
        const ns = await loadNamespace(sub.source.sourceId);
        loaded.set(sub.source.sourceId, ns);
        subSlots[sub.source.subagentId] = { kind: "module", sourceId: sub.source.sourceId };
        let exportedValue = ns.default;
        const wsName = workspaceSubagentName(exportedValue);
        if (wsName !== undefined && isRemoteAgentDefinition(exportedValue)) {
          exportedValue = await resolveWorkspaceSubagentDescription(
            exportedValue,
            wsName,
            sub.source,
          );
        }
        if (isRemoteAgentDefinition(exportedValue)) {
          remoteAgents.push(
            definedFields<HostRemoteAgentMetadata>({
              binding: b,
              description: exportedValue.description ?? `Remote agent ${sub.source.subagentId}.`,
              logicalPath: sub.source.logicalPath,
              name: sub.source.subagentId,
              nodeId: childId,
              owner: sub.owner,
              parentNodeId: nodeId,
              path: exportedValue.path ?? "/api/eve",
              sourceId: sub.source.sourceId,
              sourceKind: "module",
              tool: exportedValue.tool,
              url: typeof exportedValue.url === "string" ? exportedValue.url : undefined,
            }),
          );
        }
      } else {
        const childCfg = await scanNode(
          sub.source.manifest,
          childId,
          sub.nodePath,
          false,
          {
            agentName: sub.source.subagentId,
            bindings: { ...parent?.bindings, ...bindings },
            externalDependencies: effectiveNodeExternals,
            ...definedFields({
              extensionScope: sub.extensionScope,
              liveLoaders,
              mountId: sub.mountId,
            }),
            mounts,
            mountSourceIds,
            owner: sub.owner,
          },
          effectiveModel,
        );
        childConfigs.set(childId, childCfg);
        subSlots[sub.source.subagentId] = { kind: "node", nodeId: childId };
        subagents.push(
          definedFields<HostSubagentMetadata>({
            description: childCfg.description,
            entryPath: sub.source.entryPath,
            logicalPath: sub.source.logicalPath,
            name: sub.source.subagentId,
            nodeId: childId,
            owner: sub.owner,
            parentNodeId: nodeId,
            rootPath: sub.source.rootPath,
            sourceId: sub.source.sourceId,
            sourceKind: "module",
          }),
        );
      }
    }

    const disabled = disabledToolNames(composed.composition);
    const workspaceRootEntries = deriveResourceRootEntries(manifest.sandboxWorkspaces);
    const workspaceSourcePaths = manifest.sandboxWorkspaces.map((w) => w.sourcePath);
    const slots: StaticNodeSlotMap = definedFields({
      channels,
      configSourceId,
      connections,
      disabledTools: disabled.length > 0 ? disabled : undefined,
      hooks,
      instructions,
      memory,
      name: configValue?.name ?? parent?.agentName ?? manifest.agentId,
      sandboxSourceId,
      schedules,
      skills,
      subagents: subSlots,
      tools: orderedTools,
      workspaceRootEntries: workspaceRootEntries.length > 0 ? workspaceRootEntries : undefined,
      workspaceSourcePaths: workspaceSourcePaths.length > 0 ? workspaceSourcePaths : undefined,
    });
    const cfg = assembleNodeConfig(
      slots,
      loaded,
      staticResources,
      childConfigs,
      nodeId,
      inheritedModel,
    );
    if (!isRoot && cfg.experimental?.workflow?.vm !== undefined) {
      throw new Error(
        `Workflow VM configuration is only supported on the root agent config. Remove "experimental.workflow.vm" from "${manifest.agentId}".`,
      );
    }
    const sandboxRevisionHash = await computeSandboxRevisionHash({
      bindings,
      configSourceId,
      sandbox: cfg.sandbox,
      sandboxSourceId,
    });
    skillsByNodeId.set(nodeId, nodeSkills);
    nodeSlots[nodeId] = slots;
    nodes[nodeId] = definedFields<HostNodeMetadata>({
      agentRoot: manifest.agentRoot,
      appRoot: input.appRoot,
      bindings,
      channelRoutes: createCompiledChannelRoutePlan({
        bindings,
        channels: toChannelRouteDescriptors(
          resolveChannelsFromConfig(cfg.channels, manifest.agentId),
          bindings,
          channels,
        ),
        diagnostics: input.diagnostics,
        nodeId,
        sources: descriptorById,
      }),
      extensionMounts,
      externalDependencies: effectiveNodeExternals,
      remoteAgents,
      sandboxProviderName: extractSandboxProviderName(cfg.sandbox),
      sandboxRevisionHash,
      sandboxWorkspaces: manifest.sandboxWorkspaces,
      sourceComposition: composed.composition,
      workspaceResourceRoot: { logicalPath: "", rootEntries: workspaceRootEntries },
    });
    return cfg;
  };

  const agentConfig = await scanNode(
    input.manifest,
    ROOT_COMPILED_AGENT_NODE_ID,
    "",
    true,
    input.initialParent,
    input.parentModel,
  );
  const rootAgentName = agentConfig.name ?? input.manifest.agentId;
  resolveSchedulesFromConfig(agentConfig.schedules, rootAgentName);
  resolveInlineScheduleCollections(agentConfig.schedules, rootAgentName);
  const wf = agentConfig.experimental?.workflow;
  return {
    agentConfig,
    hostMetadata: definedFields<HostBuildMetadata>({
      agentName: rootAgentName,
      agentRoot: input.manifest.agentRoot,
      appRoot: input.appRoot,
      diagnosticsSummary: summarizeCompilerDiagnostics(input.diagnostics),
      extensionMounts: allMounts,
      externalDependencies: [...allExternals],
      nodes,
      subagents,
      workflowVm: wf?.vm,
      workflowWorld: wf?.world,
    }),
    moduleGraph,
    nodeSlots,
    skillsByNodeId,
    staticResources,
  };
}

export const buildStaticManifest = async (
  input: Omit<BuildManifestOptions, "artifactLocations"> = {},
): Promise<BuildManifestResult> =>
  (await runBuildManifest(input, BuildManifestError.fromDurableArtifacts)).result;

export const buildStaticManifestInWorkspace = async (
  input: BuildManifestOptions & {
    readonly artifactLocations: CompilerArtifactLocations;
    readonly startPath: string;
  },
): Promise<{ readonly moduleGraph: AuthoredModuleGraph; readonly result: BuildManifestResult }> =>
  await runBuildManifest(input, BuildManifestError.fromTransientArtifacts);

async function runBuildManifest(
  input: BuildManifestOptions,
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
  const scanned = await scanAgentManifest({
    appRoot: project.appRoot,
    developmentExtensions: input.developmentExtensions,
    diagnostics,
    manifest: discovered.manifest,
  });
  let hostMetadata = scanned.hostMetadata;
  if (
    input.writeToDisk !== false ||
    Object.values(hostMetadata.nodes).some((n) => n.workspaceResourceRoot.rootEntries.length > 0) ||
    [...scanned.skillsByNodeId.values()].some((l) =>
      l.some((s) => s.sourceKind === "skill-package" || s.sourceKind === "module"),
    )
  ) {
    hostMetadata = await materializeWorkspaceResources({
      compileDirectoryPath: paths.compileDirectoryPath,
      hostMetadata,
      skillsByNodeId: scanned.skillsByNodeId,
    });
  }
  const toJson = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
  const diagnosticsArtifact = {
    diagnostics: [...diagnostics],
    kind: "eve-compiler-diagnostics" as const,
    summary: summarizeCompilerDiagnostics(diagnostics),
    version: 2 as const,
  };
  const [discoveryManifestJson, diagnosticsArtifactJson] = [
    toJson(discovered.manifest),
    toJson(diagnosticsArtifact),
  ];
  const agentEntrySource = createStaticAgentEntrySource({
    agentEntryPath: publishedPaths.agentEntryPath,
    data: "inline",
    hostMetadata,
    nodeSlots: scanned.nodeSlots,
    staticResources: scanned.staticResources,
  });
  const metadata = createCompileMetadata({
    agentEntrySource,
    appRoot: project.appRoot,
    diagnosticsArtifactJson,
    diagnosticsSummary: diagnosticsArtifact.summary,
    discoveryManifestJson,
    paths: publishedPaths,
  });
  if (input.writeToDisk !== false) {
    await Promise.all([
      mkdir(paths.discoveryDirectoryPath, { recursive: true }),
      mkdir(paths.compileDirectoryPath, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(paths.agentEntryPath, agentEntrySource),
      writeFile(paths.diagnosticsPath, diagnosticsArtifactJson),
      writeFile(paths.discoveryManifestPath, discoveryManifestJson),
      writeFile(paths.compileMetadataPath, toJson(metadata)),
      writeFile(paths.modelMetadataPath, toJson(modelMetadata)),
      writeFile(
        paths.sandboxPreparedArtifactsPath,
        toJson(createSandboxPreparedArtifactsManifest([])),
      ),
    ]);
  }
  const result: BuildManifestResult = {
    agentConfig: scanned.agentConfig,
    diagnostics,
    hostMetadata,
    metadata,
    modelMetadata,
    nodeSlots: scanned.nodeSlots,
    paths,
    project,
    staticResources: scanned.staticResources,
  };
  if (diagnostics.some((d) => d.severity === "error")) throw createError(result);
  return { moduleGraph: scanned.moduleGraph, result };
}

export async function loadAgentConfigFromDirectory(
  agentRoot: string,
  options: {
    readonly appRoot?: string;
    readonly cacheBust?: string;
    readonly developmentExtensions?: DevelopmentExtensionSelection;
  } = {},
): Promise<LoadedDirectoryAgentConfig> {
  const resolvedAgentRoot = resolve(agentRoot);
  const appRoot = resolve(options.appRoot ?? dirname(resolvedAgentRoot));
  return await runWithInProcessCompile(async () => {
    const { diagnostics: rawDiagnostics, manifest } = await discoverAgent({
      agentRoot: resolvedAgentRoot,
      appRoot,
    });
    const diagnostics = rawDiagnostics.map((d) =>
      projectDiscoverDiagnostic(d, ROOT_COMPILED_AGENT_NODE_ID),
    );
    const throwIfErrors = () => {
      const errors = diagnostics.filter((d) => d.severity === "error");
      if (errors.length > 0) {
        throw new Error(
          `Failed to load agent from "${resolvedAgentRoot}": ${errors.map((e) => e.message).join("; ")}`,
        );
      }
    };
    throwIfErrors();
    const scanned = await scanAgentManifest({
      appRoot,
      cacheBust: options.cacheBust,
      developmentExtensions: options.developmentExtensions,
      diagnostics,
      manifest,
    });
    throwIfErrors();
    if (scanned.agentConfig.model === undefined) {
      throw new Error(
        `Agent directory "${resolvedAgentRoot}" is missing a model in agent.ts (defineAgent({ model: ... })).`,
      );
    }
    return {
      appRoot,
      config: scanned.agentConfig,
      hostMetadata: scanned.hostMetadata,
      id: scanned.agentConfig.id ?? manifest.agentId,
      name: scanned.agentConfig.name ?? manifest.agentId,
    };
  });
}

export async function loadDirectoryOrMountedExtensionSpec(input: {
  readonly appRoot: string;
  readonly namespace: string;
  readonly parentModel?: RuntimeAgentDefinition["model"];
  readonly sourceRoot: string;
  readonly stampedRoot?: string;
  readonly target: unknown;
}): Promise<InlineExtensionSpec> {
  const { appRoot, namespace, parentModel, sourceRoot, stampedRoot, target } = input;
  return await runWithInProcessCompile(async () => {
    if (
      stampedRoot !== undefined ||
      existsSync(join(sourceRoot, EXTENSION_COMPATIBILITY_MANIFEST_FILENAME))
    ) {
      const validated = await validateExtensionCompatibilityAtRoot({
        appRoot,
        packageName: namespace,
        source: createDiskProjectSource(),
        sourceRoot,
      });
      const err = validated.diagnostics.find((d) => d.severity === "error");
      if (err !== undefined) throw new Error(err.message);
    }
    const discovered = await discoverAgent({
      agentRoot: sourceRoot,
      appRoot: sourceRoot,
      role: "extension",
    });
    const err = discovered.diagnostics.find((d) => d.severity === "error");
    if (err !== undefined) throw new Error(err.message);
    const declarationPath = SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS.map((ext) =>
      join(sourceRoot, `extension${ext}`),
    ).find((p) => existsSync(p));
    const mountId = `extensions/${namespace}`;
    const entry =
      declarationPath !== undefined
        ? {
            config: (readMountedExtensionConfig(target) ?? {}) as JsonObject,
            declarationPath,
            mountSourcePath: declarationPath,
            packageName: `extension:${namespace}`,
            sourceRoot,
            specifier: sourceRoot,
          }
        : undefined;
    const cfg = (
      await scanAgentManifest({
        appRoot,
        diagnostics: [],
        includeFrameworkDefaults: false,
        initialParent: {
          bindings: {},
          extensionScope: { namespace, sourceRoot },
          mountId,
          mounts: new Map([
            [mountId, { ...(entry !== undefined && { entry }), mountId, sourceRoot }],
          ]),
          mountSourceIds: new Map(),
          owner: { kind: "extension", mountId, namespace, packageName: `extension:${namespace}` },
        },
        manifest: discovered.manifest,
        parentModel,
      })
    ).agentConfig;
    return definedFields<InlineExtensionSpec>({
      channels: cfg.channels,
      connections: cfg.connections,
      hooks: cfg.hooks,
      instructions: cfg.instructions,
      schedules: cfg.schedules,
      skills: cfg.skills,
      subagents: cfg.subagents,
      tools: cfg.tools,
    });
  });
}

export { EMPTY_MODEL_METADATA };
