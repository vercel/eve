import { existsSync } from "node:fs";
import { join, posix } from "node:path";

import type {
  AgentDirectoryExtensionEntry,
  AgentExtensionSpec,
  AgentInstructionSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSpec,
} from "#compiler/agent-graph/spec.js";
import { projectDiscoverDiagnostic, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import { EXTENSION_COMPATIBILITY_MANIFEST_FILENAME } from "#shared/extension-compatibility.js";
import { createCompiledSubagentNodeId } from "#shared/host-metadata.js";
import {
  projectResolvedExtensionMount,
  qualifyExtensionContributionLogicalPath,
  type ProjectedAgentSources,
  type ProjectedResourceSource,
  type ProjectedSubagentSource,
} from "#compiler/project-sources.js";
import {
  canonicalSourceSlot,
  extensionMountId,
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
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { readExtensionSourceRoot, readMountedExtensionConfig } from "#shared/extension-source.js";
import { INSTRUCTIONS_BRAND } from "#shared/instructions-definition.js";
import type { JsonObject } from "#shared/json.js";
import { isSandboxEnvironment } from "#context/sandbox-environment.js";
import { SKILL_BRAND } from "#shared/skill-definition.js";

export interface SpecExtraModule {
  readonly exportName?: string;
  readonly loadNamespace: () => Promise<ProgrammaticModuleNamespace>;
  readonly logicalPath: string;
  readonly semanticRevision?: string;
}

const SPEC_FOLDERS = ["tools", "skills", "hooks", "connections", "channels", "schedules"] as const;
const MOUNTED_EXTENSION_SYMBOL = Symbol.for("eve.mounted-extension");

export async function projectAgentSpec(
  spec: AgentSpec,
  options: {
    readonly agentRoot: string;
    readonly appRoot: string;
    readonly diagnostics: CompilerDiagnostic[];
    readonly extraModules?: readonly SpecExtraModule[];
    readonly revision: string;
    readonly sourcePrefix?: string;
  },
): Promise<{
  readonly liveLoadersByNode: Map<string, Map<string, () => Promise<ProgrammaticModuleNamespace>>>;
  readonly projectedByNode: Map<string, ProjectedAgentSources>;
  readonly rootManifest: AgentSourceManifest;
}> {
  const { agentRoot, appRoot, diagnostics, revision } = options;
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
      contrib: Pick<AgentNodeSpec, (typeof SPEC_FOLDERS)[number] | "instructions" | "subagents">,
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
          !isSingleInstructions(raw)
            ? Object.entries(raw as Readonly<Record<string, AgentInstructionSpec>>).map(
                ([n, e]) => [`instructions/${n}.ts`, e] as const,
              )
            : (Array.isArray(raw) ? raw : [raw]).map((e: AgentInstructionSpec, i, a) => [
                a.length === 1 ? "instructions.ts" : `instructions/${i}.ts`,
                e,
              ]);
        for (const [p, e] of entries) {
          addValue(
            qualify(p),
            typeof e === "string" ? defineInstructions({ content: e }) : e,
            layer,
            owner,
            prefix,
            mountId,
          );
        }
      }
      for (const folder of SPEC_FOLDERS) {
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
          if (subSpec.kind === "remote") setNodeLoader(nodeId, configSourceId, loader);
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
      addValue("agent.ts", toAgentConfigDef(nodeSpec), "application", appOwner, appPrefix);
    }
    if (nodeSpec.sandbox !== undefined) {
      registerModule(candidates, nodeId, {
        layer: "application",
        loadNamespace: async () => toSandboxNs(nodeSpec.sandbox!),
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
          for (const d of validated.diagnostics)
            diagnostics.push(projectDiscoverDiagnostic(d, sourceRoot));
          const err = validated.diagnostics.find((d) => d.severity === "error");
          if (err !== undefined) throw new Error(err.message);
          externalDependencies = validated.externalDependencies;
        }
        const discovered = await discoverAgent({
          agentRoot: sourceRoot,
          appRoot: sourceRoot,
          role: "extension",
        });
        for (const d of discovered.diagnostics)
          diagnostics.push(projectDiscoverDiagnostic(d, sourceRoot));
        const err = discovered.diagnostics.find((d) => d.severity === "error");
        if (err !== undefined) throw new Error(err.message);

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
            config: (mountedConfig ?? {}) as JsonObject,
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
  return { liveLoadersByNode, projectedByNode, rootManifest };
}

function isSingleInstructions(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (Reflect.get(value, INSTRUCTIONS_BRAND) === true) return true;
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  return (
    keys.length > 0 &&
    typeof r.content === "string" &&
    keys.every(
      (k) =>
        k === "content" ||
        (k === "role" && (r.role === undefined || r.role === "system" || r.role === "user")),
    )
  );
}

const isMountedExtensionMarker = (v: unknown): boolean =>
  typeof v === "object" && v !== null && Reflect.get(v, MOUNTED_EXTENSION_SYMBOL) === true;

const isDirectoryExtensionEntry = (v: unknown): v is AgentDirectoryExtensionEntry =>
  typeof v === "object" &&
  v !== null &&
  typeof Reflect.get(v, "root") === "string" &&
  !isMountedExtensionMarker(v);

const isExtensionHandle = (v: unknown): v is () => unknown =>
  typeof v === "function" && "config" in v && "schema" in v;

function resolveExtensionDeclarationPath(sourceRoot: string): string | undefined {
  for (const ext of SUPPORTED_AUTHORED_MODULE_FILE_EXTENSIONS) {
    const candidate = join(sourceRoot, `extension${ext}`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function normalizeSkillSpec(raw: unknown): unknown {
  if (isDynamicSentinel(raw) || (typeof raw === "object" && raw !== null && SKILL_BRAND in raw))
    return raw;
  const e = raw as {
    readonly content?: unknown;
    readonly description?: unknown;
    readonly metadata?: Readonly<Record<string, string>>;
  };
  return e &&
    typeof e === "object" &&
    typeof e.description === "string" &&
    typeof e.content === "string"
    ? defineSkill({
        content: e.content,
        description: e.description,
        ...(e.metadata !== undefined && { metadata: e.metadata }),
      })
    : raw;
}

function toAgentConfigDef(spec: AgentNodeSpec) {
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
    ...(spec.disallowedTools !== undefined && { disallowedTools: spec.disallowedTools }),
    ...(experimental !== undefined && { experimental }),
    ...(spec.limits !== undefined && { limits: spec.limits }),
    model: spec.model,
    ...(spec.modelContextWindowTokens !== undefined && {
      modelContextWindowTokens: spec.modelContextWindowTokens,
    }),
    ...(spec.reasoning !== undefined && { reasoning: spec.reasoning }),
    ...(spec.tool !== undefined && { tool: spec.tool }),
    ...(spec.allowedTools !== undefined && { tools: spec.allowedTools }),
  } as Parameters<typeof defineAgent>[0]);
}

function toSandboxNs(sandbox: AgentSandboxSpec): ProgrammaticModuleNamespace {
  if (isSandboxEnvironment(sandbox))
    return { default: defineSandbox(() => sandbox.open()), environment: sandbox };
  if (typeof sandbox === "object" && sandbox !== null && "default" in sandbox) {
    return {
      default: sandbox.default,
      ...(sandbox.environment !== undefined && { environment: sandbox.environment }),
    };
  }
  return { default: sandbox };
}
