import { posix } from "node:path";

import { createCompiledChannelRoutePlan } from "#compiler/channel-route-plan.js";
import type { CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { ExtensionCompileMount } from "#compiler/load-binding-namespace.js";
import type {
  CompiledAgentDefinition,
  CompiledChannelDefinition,
  CompiledExtensionMount,
  CompiledRemoteAgentNode,
  CompiledSubagentNode,
} from "#compiler/manifest.js";
import type { NodeModuleEvaluationContext } from "#compiler/module-lifecycle.js";
import { loadModuleBackedDefinition } from "#compiler/normalize-helpers.js";
import type {
  ComposedNodeSourceGraph,
  FinalizedNodeSourceState,
  PhaseOneNodeSourceState,
  SelectedNodeConfig,
} from "#compiler/normalize-manifest-types.js";
import type { normalizeSubagentConfig } from "#compiler/normalize-subagent.js";
import {
  createAgentModuleBinding,
  describeAgentSourceCandidate,
  extensionMountId,
  isAgentModuleCandidate,
  type AgentModuleCandidate,
  type AgentSourceBacking,
  type AgentSourceCandidate,
  type AgentSourceOwner,
  type ComposedAgentModuleCandidates,
  type CompiledModuleBinding,
} from "#compiler/source-graph.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import { mountRefNamespace } from "#discover/extensions.js";
import type { AgentSourceManifest, LocalSubagentSourceRef } from "#discover/manifest.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export async function loadSelectedNodeConfig(
  state: ComposedNodeSourceGraph,
  evaluation: NodeModuleEvaluationContext,
): Promise<SelectedNodeConfig> {
  const candidate = state.composed.selected.get("agent");
  if (candidate === undefined || !isAgentModuleCandidate(candidate)) {
    throw new Error("Every local agent node requires a selected module-backed agent.ts source.");
  }
  const binding = createAgentModuleBinding(candidate);
  const projected = state.sourcesBySourceId.get(candidate.sourceId);
  if (projected?.source.sourceKind !== "module") {
    throw new Error(`Selected agent config source "${candidate.sourceId}" was not projected.`);
  }
  return {
    binding,
    candidate,
    definition: await loadModuleBackedDefinition({
      binding,
      kind: "agent config",
      loadNamespace: evaluation.loadNamespace,
      source: projected.source,
    }),
    source: projected.source,
  };
}

export const collectSelectedSourceIds = (composed: ComposedAgentModuleCandidates): Set<string> =>
  new Set([...composed.selected.values()].map((c) => c.sourceId));

export function finalizeNodeSourceState(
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
  const patchedById = new Map<string, AgentSourceCandidate>(
    graph.orderedCandidates.map((c) => [
      c.sourceId,
      { ...c, backing: patchBacking(c.backing) } as AgentSourceCandidate,
    ]),
  );
  const patch = <T extends AgentSourceCandidate>(c: T): T => {
    const found = patchedById.get(c.sourceId);
    if (found === undefined) {
      throw new Error(`Agent source candidate "${c.sourceId}" is missing from its node.`);
    }
    return found as T;
  };
  const composed: ComposedAgentModuleCandidates = {
    composition: {
      entries: graph.composed.composition.entries.map((entry) => ({
        ...entry,
        source: { ...entry.source, backing: patchBacking(entry.source.backing) },
      })),
    },
    selected: new Map([...graph.composed.selected].map(([slot, c]) => [slot, patch(c)])),
  };
  const selectedIds = collectSelectedSourceIds(composed);
  const bindings = Object.fromEntries(
    [...patchedById.values()]
      .filter(
        (c): c is AgentModuleCandidate => selectedIds.has(c.sourceId) && isAgentModuleCandidate(c),
      )
      .map((c) => [c.sourceId, createAgentModuleBinding(c)]),
  );
  phaseOne.evaluation.setBindings(bindings);
  const subagents = graph.projected.subagents.map((e) => ({ ...e, candidate: patch(e.candidate) }));
  return {
    bindings,
    composed,
    evaluation: phaseOne.evaluation,
    orderedCandidates: graph.orderedCandidates.map(patch),
    projected: {
      candidates: graph.projected.candidates.map(patch),
      resources: graph.projected.resources.map((e) => ({
        ...e,
        candidate: patch(e.candidate),
      })) as typeof graph.projected.resources,
      subagents,
    },
    sourcesBySourceId: new Map(
      [...graph.sourcesBySourceId].map(([id, e]) => [
        id,
        { ...e, candidate: patch(e.candidate) } as typeof e,
      ]),
    ),
    subagentsBySourceId: new Map(subagents.map((e) => [e.candidate.sourceId, e])),
  };
}

export function assertRootOnlyConfig(
  config: CompiledAgentDefinition,
  isRoot: boolean,
  agentId: string,
): void {
  if (!isRoot && config.experimental?.workflow?.world !== undefined) {
    throw new Error(
      `Workflow world configuration is only supported on the root agent config. Remove "experimental.workflow.world" from "${agentId}".`,
    );
  }
}

export function assertNonExtensionSpecialTool(
  candidate: AgentModuleCandidate,
  label: string,
): void {
  if (candidate.owner.kind === "extension") {
    throw new Error(`${label} cannot be configured by an extension source.`);
  }
}

export const withExtensionNamespace = <T extends { readonly extensionNamespace?: string }>(
  definition: T,
  owner: AgentSourceOwner,
): T =>
  owner.kind === "extension" ? { ...definition, extensionNamespace: owner.namespace } : definition;

export const withDiagnosticsSummary = (
  subagents: readonly CompiledSubagentNode[],
  diagnosticsSummary: DiscoverDiagnosticsSummary,
): CompiledSubagentNode[] =>
  subagents.map((subagent) => ({
    ...subagent,
    agent: { ...subagent.agent, diagnosticsSummary },
  })) as CompiledSubagentNode[];

export function expectSubagentDescription(
  config: CompiledAgentDefinition,
  source: LocalSubagentSourceRef,
): string {
  if (config.description === undefined || config.description.trim().length === 0) {
    throw new Error(`Subagent "${source.logicalPath}" must define a non-empty description.`);
  }
  return config.description;
}

export function createCompiledRemoteAgent(input: {
  readonly binding: CompiledModuleBinding;
  readonly definition: Extract<
    ReturnType<typeof normalizeSubagentConfig>,
    { readonly kind: "remote" }
  >;
  readonly nodeId: string;
  readonly owner: AgentSourceOwner;
  readonly parentNodeId: string;
  readonly source: LocalSubagentSourceRef;
  readonly sourceRef: ModuleSourceRef;
}): CompiledRemoteAgentNode {
  const logicalPath =
    input.source.logicalPath.endsWith(".ts") || input.source.logicalPath.endsWith(".js")
      ? input.source.logicalPath
      : posix.join(input.source.logicalPath, "agent.ts");
  return {
    backing: { kind: "resource", sourcePath: input.source.entryPath },
    binding: {
      backing: input.binding.backing,
      logicalPath,
      owner: input.owner,
      usage: input.binding.usage,
    },
    description: input.definition.description,
    entryPath: input.source.entryPath,
    ...(input.sourceRef.exportName !== undefined && { exportName: input.sourceRef.exportName }),
    logicalPath,
    name: input.source.subagentId,
    nodeId: input.nodeId,
    owner: input.owner,
    parentNodeId: input.parentNodeId,
    path: input.definition.path,
    rootPath: input.source.rootPath,
    sourceId: input.source.sourceId,
    sourceKind: "module",
    ...(input.definition.tool !== undefined && { tool: input.definition.tool }),
    ...(input.definition.url !== undefined && { url: input.definition.url }),
  };
}

export function compileChannelRoutes(
  state: FinalizedNodeSourceState,
  channels: readonly CompiledChannelDefinition[],
  diagnostics: CompilerDiagnostic[],
  nodeId: string,
) {
  const channelRoutes = createCompiledChannelRoutePlan({
    bindings: state.bindings,
    channels,
    diagnostics,
    nodeId,
    sources: Object.fromEntries(
      state.orderedCandidates.map((c) => [c.sourceId, describeAgentSourceCandidate(c)]),
    ),
  });
  for (const channel of channelRoutes.effective) {
    state.evaluation.requireRuntimeEntry(channel.sourceId);
  }
  return channelRoutes;
}

function resolveExtensionMountSource(
  manifest: AgentSourceManifest,
  mount: AgentSourceManifest["resolvedExtensions"][number],
  nodePath: string,
) {
  const mountRef =
    mount.programmaticDeclaration ??
    manifest.extensions.find((entry) => mountRefNamespace(entry.logicalPath) === mount.namespace);
  if (mountRef === undefined) return undefined;
  return {
    logicalPath: mountRef.logicalPath,
    mountId: extensionMountId(nodePath, mount.namespace),
    mountSourceId: mountRef.sourceId,
    mountSourcePath: posix.join(manifest.agentRoot, mountRef.logicalPath),
  };
}

export function createExtensionCompileMounts(
  manifest: AgentSourceManifest,
  nodePath: string,
): { mounts: Map<string, ExtensionCompileMount>; sourceIds: Map<string, string> } {
  const mounts = new Map<string, ExtensionCompileMount>();
  const sourceIds = new Map<string, string>();
  for (const mount of manifest.resolvedExtensions) {
    const source = resolveExtensionMountSource(manifest, mount, nodePath);
    if (source === undefined) continue;
    sourceIds.set(source.mountId, source.mountSourceId);
    mounts.set(source.mountId, {
      entry:
        mount.programmaticDeclaration === undefined
          ? {
              mountSourcePath: source.mountSourcePath,
              packageName: mount.packageName,
              sourceRoot: mount.sourceRoot,
              specifier: mount.specifier,
            }
          : mount.programmaticDeclaration.inlineMount === true
            ? {
                config: mount.programmaticDeclaration.config,
                declarationPath: mount.programmaticDeclaration.entryPath,
                mountSourcePath: source.mountSourcePath,
                packageName: mount.packageName,
                sourceRoot: mount.sourceRoot,
                specifier: mount.specifier,
              }
            : undefined,
      mountId: source.mountId,
      sourceRoot: mount.sourceRoot,
    });
  }
  return { mounts, sourceIds };
}

export function compileExtensionMounts(
  manifest: AgentSourceManifest,
  composed: ComposedAgentModuleCandidates,
  nodePath: string,
): CompiledExtensionMount[] {
  const selected = collectSelectedSourceIds(composed);
  return manifest.resolvedExtensions.flatMap((mount) => {
    const source = resolveExtensionMountSource(manifest, mount, nodePath);
    if (source === undefined || !selected.has(source.mountSourceId)) return [];
    return [
      {
        externalDependencies: [...mount.externalDependencies],
        mountId: source.mountId,
        mountLogicalPath: source.logicalPath,
        mountSourceId: source.mountSourceId,
        mountSourcePath: source.mountSourcePath,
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

export const mergeExternalDependencies = (
  ...lists: ReadonlyArray<readonly string[] | undefined>
): string[] => [...new Set(lists.flatMap((list) => list ?? []))];
