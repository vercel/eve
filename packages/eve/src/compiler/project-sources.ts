import { join, posix } from "node:path";

import {
  type AgentSourceManifest,
  type AgentSourceRef,
  type ConnectionSourceRef,
  type InstructionsSourceRef,
  type LocalSubagentSourceRef,
  type ScheduleSourceRef,
  type SkillSourceRef,
  sourceKindOf,
} from "#discover/manifest.js";
import { mountRefNamespace } from "#discover/extensions.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import {
  canonicalSourceSlot,
  extensionMountId,
  isAgentModuleCandidate,
  type AgentModuleCandidate,
  type AgentResourceCandidate,
  type AgentSourceCandidate,
  type AgentSourceLayer,
  type AgentSourceOwner,
} from "#compiler/source-graph.js";

export type ProjectedModuleSource =
  | {
      readonly candidate: AgentModuleCandidate;
      readonly kind: "connection";
      readonly source: ConnectionSourceRef;
    }
  | {
      readonly candidate: AgentModuleCandidate;
      readonly kind:
        | "channel"
        | "config"
        | "extension"
        | "hook"
        | "instructions"
        | "memory"
        | "sandbox"
        | "schedule"
        | "skill"
        | "tool";
      readonly source: ModuleSourceRef;
    };

export type ProjectedResourceSource =
  | {
      readonly candidate: AgentResourceCandidate;
      readonly kind: "instructions";
      readonly source: InstructionsSourceRef;
    }
  | {
      readonly candidate: AgentResourceCandidate;
      readonly kind: "schedule";
      readonly source: ScheduleSourceRef;
    }
  | {
      readonly candidate: AgentResourceCandidate;
      readonly kind: "skill";
      readonly source: SkillSourceRef;
    };

export type ProjectedSource = ProjectedModuleSource | ProjectedResourceSource;

export interface ProjectedSubagentSource {
  readonly mountId?: string;
  readonly candidate: AgentResourceCandidate;
  readonly nodePath: string;
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly owner: AgentSourceOwner;
  readonly source: LocalSubagentSourceRef;
}

export interface ProjectedAgentSources {
  readonly candidates: readonly AgentSourceCandidate[];
  readonly resources: readonly ProjectedResourceSource[];
  readonly subagents: readonly ProjectedSubagentSource[];
}

export function projectResolvedExtensionMount(input: {
  readonly candidates: AgentSourceCandidate[];
  readonly externalDependencies: readonly string[];
  readonly mount: AgentSourceManifest["resolvedExtensions"][number];
  readonly nodeId: string;
  readonly nodePath: string;
  readonly resources: ProjectedResourceSource[];
  readonly subagents: ProjectedSubagentSource[];
}): void {
  const { mount } = input;
  const mountId = extensionMountId(input.nodePath, mount.namespace);
  const scope = { namespace: mount.namespace, sourceRoot: mount.sourceRoot };
  projectManifest({
    candidates: input.candidates,
    extensionScope: scope,
    externalDependencies: [
      ...new Set([...input.externalDependencies, ...mount.externalDependencies]),
    ],
    layer: "extension-package",
    manifest: mount.manifest,
    mountId,
    namespace: mount.namespace,
    nodeId: input.nodeId,
    owner: {
      kind: "extension",
      mountId,
      namespace: mount.namespace,
      packageName: mount.packageName,
    },
    resources: input.resources,
    sourceIdPrefix: `ext:${mount.namespace}:`,
    subagents: input.subagents,
    subagentsPath: posix.join(mountId, "subagents"),
  });
  if (mount.overrides !== undefined) {
    projectManifest({
      candidates: input.candidates,
      extensionScope: scope,
      externalDependencies: input.externalDependencies,
      layer: "extension-override",
      manifest: mount.overrides,
      mountId,
      namespace: mount.namespace,
      nodeId: input.nodeId,
      owner: { kind: "application" },
      resources: input.resources,
      sourceIdPrefix: `ext-override:${mount.namespace}:`,
      subagents: input.subagents,
      subagentsPath: posix.join(mountId, "subagents"),
    });
  }
}

export function projectAgentSources(input: {
  readonly externalDependencies: readonly string[];
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly layer?: AgentSourceLayer;
  readonly manifest: AgentSourceManifest;
  readonly nodeId: string;
  readonly nodePath: string;
  readonly owner?: AgentSourceOwner;
  readonly mountId?: string;
}): ProjectedAgentSources {
  const candidates: AgentSourceCandidate[] = [];
  const resources: ProjectedResourceSource[] = [];
  const subagents: ProjectedSubagentSource[] = [];

  projectManifest({
    candidates,
    declarationMountIds: new Map(
      input.manifest.extensions.map((source) => [
        source.sourceId,
        posix.join(input.nodePath, "extensions", mountRefNamespace(source.logicalPath)),
      ]),
    ),
    extensionScope: input.extensionScope,
    externalDependencies: input.externalDependencies,
    layer: input.layer ?? "application",
    manifest: input.manifest,
    mountId: input.mountId,
    nodeId: input.nodeId,
    owner: input.owner ?? { kind: "application" },
    resources,
    subagents,
    subagentsPath: posix.join(input.nodePath, "subagents"),
  });

  for (const mount of [...input.manifest.resolvedExtensions].sort((a, b) =>
    a.namespace.localeCompare(b.namespace),
  )) {
    projectResolvedExtensionMount({
      candidates,
      externalDependencies: input.externalDependencies,
      mount,
      nodeId: input.nodeId,
      nodePath: input.nodePath,
      resources,
      subagents,
    });
  }

  return { candidates, resources, subagents };
}

export function listApplicationModulePaths(manifest: AgentSourceManifest): string[] {
  const sources: readonly { readonly logicalPath: string; readonly sourceKind: string }[] = [
    ...(manifest.configModule === undefined ? [] : [manifest.configModule]),
    ...manifest.sources,
  ];
  return [
    ...sources.flatMap((s) =>
      s.sourceKind === "module" ? [join(manifest.agentRoot, s.logicalPath)] : [],
    ),
    ...manifest.subagents.flatMap((sub) => listApplicationModulePaths(sub.manifest)),
  ];
}

export function projectSelectedSources(input: {
  readonly candidates: Iterable<AgentSourceCandidate>;
  readonly resources: readonly ProjectedResourceSource[];
}): readonly ProjectedSource[] {
  const byId = new Map(input.resources.map((entry) => [entry.candidate.sourceId, entry]));
  const projected: ProjectedSource[] = [];
  for (const candidate of input.candidates) {
    if (!isAgentModuleCandidate(candidate)) {
      const resource = byId.get(candidate.sourceId);
      if (resource !== undefined) projected.push(resource);
      continue;
    }
    const source: ModuleSourceRef = {
      exportName: candidate.exportName,
      logicalPath: candidate.logicalPath,
      sourceId: candidate.sourceId,
      sourceKind: "module",
    };
    const slot = canonicalSourceSlot(candidate.logicalPath);
    if (slot.startsWith("connections/")) {
      const stripped = stripLogicalPathExtension(candidate.logicalPath).replace(
        /^connections\//,
        "",
      );
      const connectionName = stripped.endsWith("/connection")
        ? stripped.slice(0, -"/connection".length)
        : stripped;
      projected.push({ candidate, kind: "connection", source: { ...source, connectionName } });
      continue;
    }
    const root = slot.split("/", 1)[0]!;
    const kind =
      root === "agent" ? "config" : root === "extensions" ? "extension" : sourceKindOf(slot);
    if (kind === undefined || kind === "connection") {
      throw new Error(`Agent module source slot "${candidate.logicalPath}" is not compiled yet.`);
    }
    projected.push({ candidate, kind, source });
  }
  return projected;
}

function projectManifest(input: {
  readonly candidates: AgentSourceCandidate[];
  readonly declarationMountIds?: ReadonlyMap<string, string>;
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly externalDependencies: readonly string[];
  readonly layer: AgentSourceLayer;
  readonly manifest: AgentSourceManifest;
  readonly mountId?: string;
  readonly namespace?: string;
  readonly nodeId: string;
  readonly owner: AgentSourceOwner;
  readonly resources: ProjectedResourceSource[];
  readonly sourceIdPrefix?: string;
  readonly subagents: ProjectedSubagentSource[];
  readonly subagentsPath: string;
}): void {
  const toPath = (p: string) =>
    input.namespace === undefined ? p : qualifyExtensionContributionLogicalPath(p, input.namespace);
  const toName = (n: string) => (input.namespace === undefined ? n : `${input.namespace}__${n}`);
  const toId = (id: string) => `${input.sourceIdPrefix ?? ""}${id}`;

  const pushModule = (
    source: ModuleSourceRef,
    logicalOverride?: string,
    mountId = input.mountId,
  ) => {
    const baseBacking = {
      externalDependencies: [...input.externalDependencies],
      kind: "filesystem" as const,
      mountId,
      sourcePath: join(input.manifest.agentRoot, source.logicalPath),
    };
    const backing =
      input.owner.kind === "extension" && input.extensionScope !== undefined
        ? { ...baseBacking, extensionScope: input.extensionScope }
        : baseBacking;
    input.candidates.push({
      backing,
      exportName: source.exportName,
      form: "direct",
      layer: input.layer,
      logicalPath: toPath(logicalOverride ?? source.logicalPath),
      nodeId: input.nodeId,
      owner: input.owner,
      sourceId: toId(source.sourceId),
    });
  };

  const pushResource = (source: Exclude<AgentSourceRef, ModuleSourceRef>) => {
    const logicalPath = toPath(source.logicalPath);
    const projected =
      source.sourceKind === "skill-package"
        ? {
            ...source,
            name: toName(source.name),
            logicalPath,
            sourceId: toId(source.sourceId),
          }
        : {
            ...source,
            logicalPath,
            sourceId: toId(source.sourceId),
          };
    const candidate: AgentResourceCandidate = {
      backing: {
        kind: "resource",
        sourcePath:
          source.sourceKind === "skill-package"
            ? source.skillFilePath
            : join(input.manifest.agentRoot, source.logicalPath),
      },
      form: "direct",
      layer: input.layer,
      logicalPath,
      nodeId: input.nodeId,
      owner: input.owner,
      sourceId: projected.sourceId,
    };
    input.candidates.push(candidate);
    input.resources.push({
      candidate,
      kind: sourceKindOf(source.logicalPath),
      source: projected,
    } as ProjectedResourceSource);
  };

  if (input.manifest.configModule !== undefined) {
    const lp = input.manifest.configModule.logicalPath;
    pushModule(
      input.manifest.configModule,
      canonicalSourceSlot(lp) === "agent" ? undefined : "agent.ts",
    );
  }
  const resolvedNamespaces = new Set(input.manifest.resolvedExtensions.map((m) => m.namespace));
  for (const source of input.manifest.extensions) {
    if (!resolvedNamespaces.has(mountRefNamespace(source.logicalPath))) continue;
    pushModule(source, undefined, input.declarationMountIds?.get(source.sourceId));
  }
  for (const source of input.manifest.sources) {
    if (source.sourceKind === "module") pushModule(source);
    else pushResource(source);
  }
  for (const source of input.manifest.subagents) {
    const name = toName(source.subagentId);
    const logicalPath = toPath(source.logicalPath);
    if (name === "agent") {
      throw new Error(
        `Subagent "${logicalPath}" uses the reserved name "agent". Rename its path; eve reserves "agent" for the built-in root-copy target.`,
      );
    }
    const projectedSource = {
      ...source,
      logicalPath,
      sourceId: toId(source.sourceId),
      subagentId: name,
    };
    const candidate: AgentResourceCandidate = {
      backing: { kind: "resource", sourcePath: source.entryPath },
      form: "direct",
      layer: input.layer,
      logicalPath,
      nodeId: input.nodeId,
      owner: input.owner,
      sourceId: projectedSource.sourceId,
    };
    input.candidates.push(candidate);
    input.subagents.push({
      candidate,
      ...(input.extensionScope !== undefined && { extensionScope: input.extensionScope }),
      mountId: input.mountId,
      nodePath: posix.join(input.subagentsPath, source.subagentId),
      owner: input.owner,
      source: projectedSource,
    });
  }
}

const EXTENSION_CONTRIBUTION_ROOTS = new Set([
  "channels",
  "connections",
  "hooks",
  "instructions",
  "schedules",
  "skills",
  "subagents",
  "tools",
]);

export function qualifyExtensionContributionLogicalPath(
  logicalPath: string,
  namespace: string,
): string {
  const parts = logicalPath.split("/");
  if (parts.length === 1) {
    const slot = stripLogicalPathExtension(logicalPath);
    if (slot === "instructions" || slot === "system") {
      return `instructions/${namespace}${logicalPath.slice(logicalPath.lastIndexOf("."))}`;
    }
    throw new Error(`Extension source slot "${logicalPath}" cannot be namespace-scoped.`);
  }
  if (!EXTENSION_CONTRIBUTION_ROOTS.has(parts[0]!)) {
    throw new Error(`Extension source slot "${logicalPath}" cannot be namespace-scoped.`);
  }
  parts[1] = `${namespace}__${parts[1]}`;
  return parts.join("/");
}
