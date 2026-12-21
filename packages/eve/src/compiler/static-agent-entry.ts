import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, posix, relative, resolve, win32 } from "node:path";

import { summarizeCompilerDiagnostics, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { projectSelectedSources } from "#compiler/project-sources.js";
import {
  createAgentModuleBinding,
  isAgentModuleCandidate,
  canonicalSourceSlot,
  type CompiledModuleBinding,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import type { MaterializableNodeSkill } from "#compiler/workspace-resources.js";
import { getBoundSandboxEnvironment, isSandboxEnvironment } from "#context/sandbox-environment.js";
import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import type { ResolvedDiscoveryProject } from "#discover/project.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { readSkillPackageFiles } from "#embed/directory-loader.js";
import type { RuntimeCompilerArtifactPaths } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { resolveChannelsFromConfig } from "#hosts/runtime/inline-agent-plan.js";
import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { tagExtensionMountId } from "#internal/bundler/extension-mount-plugin.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import {
  bindingMountId,
  type ChannelRouteDescriptor,
  type HostBuildMetadata,
  type HostNodeMetadata,
  type HostRemoteAgentMetadata,
} from "#shared/host-metadata.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import { relativizeAppRootPaths } from "#shared/portable-app-root.js";

export interface StaticNodeSlotMap {
  readonly channels: Readonly<Record<string, string>>;
  readonly configSourceId?: string;
  readonly connections: Readonly<Record<string, string>>;
  readonly disabledTools?: readonly string[];
  readonly hooks: Readonly<Record<string, string>>;
  readonly instructions: readonly {
    readonly kind: "module" | "static";
    readonly slot?: string;
    readonly sourceId: string;
  }[];
  readonly memory: Readonly<Record<string, string>>;
  readonly name: string;
  readonly sandboxSourceId?: string;
  readonly schedules: Readonly<
    Record<string, { readonly kind: "module" | "static"; readonly sourceId: string }>
  >;
  readonly skills: Readonly<
    Record<string, { readonly kind: "module" | "static"; readonly sourceId: string }>
  >;
  readonly subagents: Readonly<
    Record<
      string,
      | { readonly kind: "node"; readonly nodeId: string }
      | { readonly kind: "module"; readonly sourceId: string }
    >
  >;
  readonly tools: Readonly<Record<string, string>>;
  readonly workspaceRootEntries?: readonly string[];
}

export interface StaticAgentEntryData {
  readonly hostMetadata: HostBuildMetadata;
  readonly staticResources: Readonly<Record<string, unknown>>;
}

interface BoundModule {
  readonly binding: CompiledModuleBinding;
  readonly sourceId: string;
}

interface RenderedBoundModule {
  readonly bindingName: string;
  readonly importSpecifier?: string;
  readonly initializer: string;
  readonly sourceId: string;
}

export function collectRuntimeModuleBindingsForNode(
  node: HostNodeMetadata,
): readonly BoundModule[] {
  const modules = new Map<string, CompiledModuleBinding>(
    Object.entries(node.bindings).filter(([, b]) => b.usage.runtimeEntry),
  );
  for (const remote of node.remoteAgents) {
    if (remote.binding.usage.runtimeEntry && !modules.has(remote.sourceId))
      modules.set(remote.sourceId, remote.binding);
  }
  return orderBoundModules(
    [...modules]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sourceId, binding]) => ({ binding, sourceId })),
  );
}

export function collectRootChannelModuleBindings(
  nodeMeta: HostNodeMetadata,
): readonly BoundModule[] {
  const mountSourceIds = new Map(nodeMeta.extensionMounts.map((m) => [m.mountId, m.mountSourceId]));
  const requiredIds = new Set<string>();
  const addWithMount = (sourceId: string): void => {
    if (requiredIds.has(sourceId)) return;
    const binding = nodeMeta.bindings[sourceId];
    if (binding === undefined || !binding.usage.runtimeEntry) return;
    requiredIds.add(sourceId);
    const mountId = bindingMountId(binding);
    const mountSourceId = mountId === undefined ? undefined : mountSourceIds.get(mountId);
    if (mountSourceId !== undefined && mountSourceId !== sourceId) {
      addWithMount(mountSourceId);
    }
  };
  for (const route of nodeMeta.channelRoutes.effective) {
    addWithMount(route.sourceId);
  }
  return [...requiredIds]
    .sort((a, b) => a.localeCompare(b))
    .map((sourceId) => ({ binding: nodeMeta.bindings[sourceId]!, sourceId }));
}

export function createStaticAgentEntryData(input: {
  readonly hostMetadata: HostBuildMetadata;
  readonly staticResources: Readonly<Record<string, unknown>>;
}): StaticAgentEntryData {
  return {
    hostMetadata: input.hostMetadata,
    staticResources: input.staticResources,
  };
}

function staticResourceKey(nodeId: string | undefined, sourceId: string): string {
  return nodeId === undefined || nodeId === ROOT_COMPILED_AGENT_NODE_ID
    ? sourceId
    : `${nodeId}::${sourceId}`;
}

export function createStaticAgentEntrySource(input: {
  readonly agentEntryPath: string;
  readonly data: "factory" | "inline";
  readonly hostMetadata: HostBuildMetadata;
  readonly importSpecifierStyle?: "absolute" | "relative";
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly programmaticLoaderImportSpecifier?: string;
  readonly sharedRootModules?: {
    readonly importSpecifier: string;
    readonly sourceIds: ReadonlySet<string>;
  };
  readonly staticResources: Readonly<Record<string, unknown>>;
}): string {
  const fromDirectory = dirnamePath(input.agentEntryPath);
  const style = input.importSpecifierStyle ?? "relative";
  const nodeIds = [
    ROOT_COMPILED_AGENT_NODE_ID,
    ...input.hostMetadata.subagents.map((s) => s.nodeId).sort((a, b) => a.localeCompare(b)),
  ];
  let index = 0;
  let usesProgrammaticLoader = false;
  let usesSharedRootModules = false;
  const allModules: RenderedBoundModule[] = [];
  const exprByNode = new Map<string, Map<string, string>>();

  for (const nodeId of nodeIds) {
    const nodeMeta = input.hostMetadata.nodes[nodeId];
    if (nodeMeta === undefined) throw new Error(`Missing host metadata for node "${nodeId}".`);
    const allRaw = collectRuntimeModuleBindingsForNode(nodeMeta);
    const sharedIds =
      nodeId === ROOT_COMPILED_AGENT_NODE_ID ? input.sharedRootModules?.sourceIds : undefined;
    const nodeExprs = new Map<string, string>();
    const rawModules: BoundModule[] = [];
    for (const m of allRaw) {
      if (sharedIds?.has(m.sourceId)) {
        usesSharedRootModules = true;
        nodeExprs.set(m.sourceId, `rootChannelModules[${JSON.stringify(m.sourceId)}]`);
      } else {
        rawModules.push(m);
      }
    }
    const rendered = renderBoundNodeModules({
      fromDirectory,
      nextBindingName: () => `module_${index++}`,
      nodeMeta,
      rawModules,
      style,
    });
    if (rendered.usesProgrammaticLoader) usesProgrammaticLoader = true;
    for (const m of rendered.modules) {
      allModules.push(m);
      nodeExprs.set(m.sourceId, m.bindingName);
    }
    exprByNode.set(nodeId, nodeExprs);
  }

  const channelVarByNodeAndSid = new Map<string, string>();
  const channelInitializers: string[] = [];
  let channelIndex = 0;
  for (const [nodeId, exprs] of exprByNode) {
    const slots = input.nodeSlots[nodeId];
    if (slots === undefined) continue;
    for (const sid of Object.values(slots.channels)) {
      const expr = exprs.get(sid);
      if (expr === undefined) continue;
      const varName = `resolved_channel_${channelIndex++}`;
      channelVarByNodeAndSid.set(`${nodeId}::${sid}`, varName);
      channelInitializers.push(
        `const ${varName} = typeof (${expr}?.default) === "function" ? await (${expr}.default)() : (${expr}?.default);`,
      );
    }
  }

  const renderNodeConfig = (nodeId: string): string => {
    const slots = input.nodeSlots[nodeId];
    const exprs = exprByNode.get(nodeId) ?? new Map<string, string>();
    if (slots === undefined) throw new Error(`Missing static node slots for "${nodeId}".`);
    const modDefault = (sourceId: string): string => `(${exprs.get(sourceId)}?.default)`;
    const staticKeyFor = (sourceId: string): string => {
      const scoped = staticResourceKey(nodeId, sourceId);
      return scoped in input.staticResources ? scoped : sourceId;
    };
    const staticRef = (sourceId: string): string =>
      `data.staticResources[${JSON.stringify(staticKeyFor(sourceId))}]`;
    const renderRecord = (entries: ReadonlyArray<readonly [string, string]>): string =>
      entries.length === 0
        ? "{}"
        : `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(", ")} }`;

    const fields: string[] = [];
    const configExpr =
      slots.configSourceId === undefined
        ? undefined
        : staticKeyFor(slots.configSourceId) in input.staticResources
          ? staticRef(slots.configSourceId)
          : modDefault(slots.configSourceId);
    if (configExpr !== undefined) {
      fields.push(`...(${configExpr} ?? {})`);
    }
    fields.push(
      `id: (${configExpr !== undefined ? `${configExpr}?.id ?? ` : ""}${JSON.stringify(slots.name)})`,
    );
    fields.push(
      `name: (${configExpr !== undefined ? `${configExpr}?.name ?? ` : ""}${JSON.stringify(slots.name)})`,
    );

    if (slots.instructions.length > 0) {
      const hasSlots = slots.instructions.every((entry) => entry.slot !== undefined);
      if (hasSlots) {
        const entries = slots.instructions.map(
          (entry) =>
            `${JSON.stringify(entry.slot!)}: ${entry.kind === "static" ? staticRef(entry.sourceId) : modDefault(entry.sourceId)}`,
        );
        fields.push(`instructions: { ${entries.join(", ")} }`);
      } else {
        const items = slots.instructions.map((entry) =>
          entry.kind === "static" ? staticRef(entry.sourceId) : modDefault(entry.sourceId),
        );
        fields.push(`instructions: [${items.join(", ")}]`);
      }
    }
    const pushMapField = (
      field: string,
      entries: ReadonlyArray<readonly [string, string]>,
      mergeBase = true,
    ) => {
      if (entries.length === 0) return;
      const rendered = renderRecord(entries);
      fields.push(
        mergeBase && configExpr !== undefined
          ? `${field}: { ...${rendered}, ...(${configExpr}?.${field} ?? {}) }`
          : `${field}: ${rendered}`,
      );
    };
    pushMapField(
      "tools",
      Object.entries(slots.tools).map(([k, sid]) => [k, modDefault(sid)]),
    );
    pushMapField(
      "channels",
      Object.entries(slots.channels).map(([k, sid]) => [
        k,
        channelVarByNodeAndSid.get(`${nodeId}::${sid}`) ?? modDefault(sid),
      ]),
    );
    pushMapField(
      "connections",
      Object.entries(slots.connections).map(([k, sid]) => [k, modDefault(sid)]),
    );
    pushMapField(
      "hooks",
      Object.entries(slots.hooks).map(([k, sid]) => [k, modDefault(sid)]),
      false,
    );
    pushMapField(
      "memory",
      Object.entries(slots.memory).map(([k, sid]) => [k, modDefault(sid)]),
      false,
    );
    pushMapField(
      "schedules",
      Object.entries(slots.schedules).map(([k, entry]) => [
        k,
        entry.kind === "static" ? staticRef(entry.sourceId) : modDefault(entry.sourceId),
      ]),
    );
    pushMapField(
      "skills",
      Object.entries(slots.skills).map(([k, entry]) => [
        k,
        entry.kind === "static" ? staticRef(entry.sourceId) : modDefault(entry.sourceId),
      ]),
    );
    if (slots.sandboxSourceId !== undefined) {
      const m = exprs.get(slots.sandboxSourceId);
      fields.push(
        `sandbox: ((m) => (m?.environment !== undefined && typeof m?.default === "function" ? { environment: m.environment, select: m.default } : (m?.default ?? m?.environment)))(${m})`,
      );
    }
    pushMapField(
      "subagents",
      Object.entries(slots.subagents).map(([k, entry]) => [
        k,
        entry.kind === "node" ? renderNodeConfig(entry.nodeId) : modDefault(entry.sourceId),
      ]),
    );
    if (slots.disabledTools !== undefined && slots.disabledTools.length > 0) {
      fields.push(`disabledTools: ${JSON.stringify(slots.disabledTools)}`);
    }
    if (slots.workspaceRootEntries !== undefined && slots.workspaceRootEntries.length > 0) {
      fields.push(`workspaceSpec: { rootEntries: ${JSON.stringify(slots.workspaceRootEntries)} }`);
    }
    return `{\n    ${fields.join(",\n    ")},\n  }`;
  };

  const helperNames = [
    ...(allModules.length > 0
      ? ["interopAuthoredModuleNamespace", "memoizeModuleNamespaceFactories"]
      : []),
    ...(usesProgrammaticLoader
      ? ["loadFrameworkProgrammaticModule as loadProgrammaticModule"]
      : []),
  ];
  const loaderImport =
    input.programmaticLoaderImportSpecifier ?? "eve/internal/programmatic-source-loader";
  const imports = allModules.flatMap((m) =>
    m.importSpecifier === undefined
      ? []
      : [`import * as imported_${m.bindingName} from ${JSON.stringify(m.importSpecifier)};`],
  );
  const initializers = allModules.map((m) => `const ${m.bindingName} = ${m.initializer};`);

  return [
    "// Generated by eve. Do not edit by hand.",
    ...(helperNames.length > 0
      ? [
          `import { ${helperNames.join(", ")} } from ${JSON.stringify(normalizeEsmImportSpecifier(loaderImport))};`,
        ]
      : []),
    ...(usesSharedRootModules && input.sharedRootModules !== undefined
      ? [
          `import { rootChannelModules } from ${JSON.stringify(input.sharedRootModules.importSpecifier)};`,
        ]
      : []),
    ...imports,
    "",
    ...initializers,
    ...channelInitializers,
    ...(initializers.length > 0 || channelInitializers.length > 0 ? [""] : []),
    "export const createAgentEntry = (data) => ({",
    `  agentConfig: ${renderNodeConfig(ROOT_COMPILED_AGENT_NODE_ID)},`,
    "  agentName: data.hostMetadata.agentName,",
    "  hostMetadata: data.hostMetadata,",
    "});",
    ...(input.data === "inline"
      ? [
          "",
          `export const bundleFormatVersion = ${BUNDLE_FORMAT_VERSION};`,
          "",
          `export const agentEntryData = ${JSON.stringify(relativizeAppRootPaths(createStaticAgentEntryData(input), input.hostMetadata.appRoot))};`,
          "",
          "export const agentConfig = createAgentEntry(agentEntryData).agentConfig;",
        ]
      : []),
    "",
  ].join("\n");
}

export function createChannelsEntrySource(input: {
  readonly agentEntryPath: string;
  readonly channelsLoaderImportSpecifier: string;
  readonly hostMetadata: HostBuildMetadata;
  readonly importSpecifierStyle?: "absolute" | "relative";
  readonly programmaticSourceRegistryImportSpecifier?: string;
}): string {
  const fromDirectory = dirnamePath(input.agentEntryPath);
  const style = input.importSpecifierStyle ?? "relative";
  const nodeMeta = input.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID];
  if (nodeMeta === undefined) {
    throw new Error(`Missing host metadata for node "${ROOT_COMPILED_AGENT_NODE_ID}".`);
  }
  let index = 0;
  const { modules, usesProgrammaticLoader } = renderBoundNodeModules({
    fromDirectory,
    nextBindingName: () => `channel_module_${index++}`,
    nodeMeta,
    rawModules: collectRootChannelModuleBindings(nodeMeta),
    style,
  });
  const rootKey = JSON.stringify(ROOT_COMPILED_AGENT_NODE_ID);
  const helperNames = [
    "resolveBundledRootChannels",
    ...(modules.length > 0
      ? ["interopAuthoredModuleNamespace", "memoizeModuleNamespaceFactories"]
      : []),
  ];
  const imports = modules.flatMap((m) =>
    m.importSpecifier === undefined
      ? []
      : [`import * as imported_${m.bindingName} from ${JSON.stringify(m.importSpecifier)};`],
  );
  const initializers = modules.map((m) => `const ${m.bindingName} = ${m.initializer};`);
  const renderedModules =
    modules.length === 0
      ? "Object.freeze({})"
      : `Object.freeze({\n  ${modules.map((m) => `${JSON.stringify(m.sourceId)}: ${m.bindingName}`).join(",\n  ")}\n})`;

  return [
    "// Generated by eve. Do not edit by hand.",
    `import { ${helperNames.join(", ")} } from ${JSON.stringify(normalizeEsmImportSpecifier(input.channelsLoaderImportSpecifier))};`,
    ...(usesProgrammaticLoader
      ? [
          `import { loadFrameworkProgrammaticModule as loadProgrammaticModule } from ${JSON.stringify(normalizeEsmImportSpecifier(input.programmaticSourceRegistryImportSpecifier ?? "eve/internal/programmatic-source-loader"))};`,
        ]
      : []),
    ...imports,
    "",
    ...initializers,
    ...(initializers.length > 0 ? [""] : []),
    `export const rootChannelModules = ${renderedModules};`,
    "",
    "export const createRootChannels = (data) =>",
    "  resolveBundledRootChannels({",
    `    effectiveRoutes: data.hostMetadata.nodes[${rootKey}].channelRoutes.effective,`,
    "    modules: rootChannelModules,",
    "  });",
    "",
  ].join("\n");
}

function renderBoundNodeModules(input: {
  readonly fromDirectory: string;
  readonly nextBindingName: () => string;
  readonly nodeMeta: HostNodeMetadata;
  readonly rawModules: readonly BoundModule[];
  readonly style: "absolute" | "relative";
}): {
  readonly modules: readonly RenderedBoundModule[];
  readonly usesProgrammaticLoader: boolean;
} {
  const mounts = new Map(input.nodeMeta.extensionMounts.map((m) => [m.mountSourceId, m]));
  const mountSourceIds = new Map(
    input.nodeMeta.extensionMounts.map((m) => [m.mountId, m.mountSourceId]),
  );
  const bindingNames = new Map(
    input.rawModules.map((m) => [m.sourceId, input.nextBindingName()] as const),
  );
  const ordered = orderBoundModules(input.rawModules, (b) =>
    mountSourceIds.get(bindingMountId(b) ?? ""),
  );
  let usesProgrammaticLoader = false;
  const modules = ordered.map(({ binding, sourceId }): RenderedBoundModule => {
    const bindingName = bindingNames.get(sourceId)!;
    if (binding.backing.kind === "filesystem") {
      const mountId = bindingMountId(binding);
      const baseSpecifier = createImportSpecifier(
        input.fromDirectory,
        input.style,
        binding.backing.sourcePath,
      );
      const specifier =
        mountId === undefined ? baseSpecifier : tagExtensionMountId(baseSpecifier, mountId);
      const contribution = mountId !== undefined && !mounts.has(sourceId);
      return {
        bindingName,
        importSpecifier: contribution ? undefined : specifier,
        initializer: `memoizeModuleNamespaceFactories(interopAuthoredModuleNamespace(${contribution ? `await import(${JSON.stringify(specifier)})` : `imported_${bindingName}`}))`,
        sourceId,
      };
    }
    const mount = mounts.get(sourceId);
    if (mount?.programmaticImport !== undefined) {
      const specifier = tagExtensionMountId(mount.programmaticImport.specifier, mount.mountId);
      return {
        bindingName,
        initializer: `memoizeModuleNamespaceFactories({ default: (await import(${JSON.stringify(specifier)})).default(${JSON.stringify(mount.programmaticImport.config)}) })`,
        sourceId,
      };
    }
    usesProgrammaticLoader = true;
    return {
      bindingName,
      initializer: `await loadProgrammaticModule(${JSON.stringify(binding.backing)})`,
      sourceId,
    };
  });
  return { modules, usesProgrammaticLoader };
}

function orderBoundModules(
  modules: readonly BoundModule[],
  mountSourceId?: (binding: CompiledModuleBinding) => string | undefined,
): readonly BoundModule[] {
  const bySourceId = new Map(modules.map((m) => [m.sourceId, m]));
  const ordered: BoundModule[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (m: BoundModule): void => {
    if (visited.has(m.sourceId)) return;
    if (visiting.has(m.sourceId))
      throw new Error(`Compiled module dependency cycle includes "${m.sourceId}".`);
    visiting.add(m.sourceId);
    const mount = mountSourceId?.(m.binding);
    if (mount !== undefined && mount !== m.sourceId) {
      const dep = bySourceId.get(mount);
      if (dep !== undefined) visit(dep);
    }
    visiting.delete(m.sourceId);
    visited.add(m.sourceId);
    ordered.push(m);
  };
  for (const m of modules) visit(m);
  return ordered;
}

const isWinDrive = (p: string): boolean => /^[A-Za-z]:/.test(p);

const dirnamePath = (filePath: string): string =>
  isWinDrive(filePath) || filePath.includes("\\")
    ? win32.dirname(filePath).replaceAll("\\", "/")
    : posix.dirname(filePath);

function createImportSpecifier(
  fromDirectory: string,
  style: "absolute" | "relative",
  targetPath: string,
): string {
  const isWin = isWinDrive(fromDirectory) || isWinDrive(targetPath) || targetPath.includes("\\");
  const normalized = (isWin ? win32.normalize(targetPath) : posix.normalize(targetPath)).replaceAll(
    "\\",
    "/",
  );
  if (style === "absolute") return normalized;
  const rel = (isWin ? win32.relative : posix.relative)(fromDirectory, normalized).replaceAll(
    "\\",
    "/",
  );
  if (rel.length === 0) return "./";
  return rel.startsWith(".") || rel.startsWith("/") || isWinDrive(rel) ? rel : `./${rel}`;
}

export function assembleNodeConfig(
  slots: StaticNodeSlotMap,
  modules: ReadonlyMap<string, ProgrammaticModuleNamespace>,
  staticResources: Readonly<Record<string, unknown>>,
  childConfigs: ReadonlyMap<string, RuntimeAgentDefinition>,
  nodeId?: string,
): RuntimeAgentDefinition {
  const mod = (id: string) => modules.get(id)?.default;
  const staticVal = (id: string) => {
    const scoped = staticResourceKey(nodeId, id);
    return scoped in staticResources ? staticResources[scoped] : staticResources[id];
  };
  const base = (
    slots.configSourceId
      ? (staticVal(slots.configSourceId) ?? mod(slots.configSourceId))
      : undefined
  ) as Partial<RuntimeAgentDefinition> | undefined;
  const mapMods = (rec: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(rec).map(([k, id]) => [k, mod(id)]));
  const mapMixed = (
    rec: Readonly<
      Record<string, { readonly kind: "module" | "static"; readonly sourceId: string }>
    >,
  ) =>
    Object.fromEntries(
      Object.entries(rec).map(([k, e]) => [
        k,
        e.kind === "static" ? staticVal(e.sourceId) : mod(e.sourceId),
      ]),
    );
  const sNs = slots.sandboxSourceId ? modules.get(slots.sandboxSourceId) : undefined;
  const sandbox =
    sNs === undefined
      ? base?.sandbox
      : sNs.environment !== undefined && typeof sNs.default === "function"
        ? { environment: sNs.environment, select: sNs.default }
        : (sNs.default ?? sNs.environment);
  const subs = Object.fromEntries(
    Object.entries(slots.subagents).map(([k, e]) => [
      k,
      e.kind === "node" ? childConfigs.get(e.nodeId) : mod(e.sourceId),
    ]),
  );
  const instructions = slots.instructions.map((e) =>
    e.kind === "static" ? staticVal(e.sourceId) : mod(e.sourceId),
  );
  const merge = (a: Record<string, unknown>, b?: unknown) =>
    Object.keys(a).length > 0 || b !== undefined
      ? { ...a, ...(b as Record<string, unknown> | undefined) }
      : undefined;
  return {
    ...base,
    channels: merge(mapMods(slots.channels), base?.channels),
    connections: merge(mapMods(slots.connections), base?.connections),
    ...(Object.keys(slots.hooks).length > 0 && { hooks: mapMods(slots.hooks) }),
    id: base?.id ?? slots.name,
    ...(instructions.length > 0 && { instructions }),
    ...(Object.keys(slots.memory).length > 0 && { memory: mapMods(slots.memory) }),
    name: base?.name ?? slots.name,
    ...(sandbox !== undefined && { sandbox }),
    schedules: merge(mapMixed(slots.schedules), base?.schedules),
    skills: merge(mapMixed(slots.skills), base?.skills),
    subagents: merge(subs, base?.subagents),
    tools: merge(mapMods(slots.tools), base?.tools),
    ...(slots.workspaceRootEntries?.length && {
      workspaceSpec: { rootEntries: slots.workspaceRootEntries },
    }),
  } as RuntimeAgentDefinition;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export function createCompileMetadata(input: {
  agentEntrySource: string;
  appRoot: string;
  diagnosticsArtifactJson: string;
  diagnosticsSummary: DiscoverDiagnosticsSummary;
  discoveryManifestJson: string;
  paths: RuntimeCompilerArtifactPaths;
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

export function extractSandboxProviderName(sandbox: unknown): string | undefined {
  if (sandbox === undefined) return undefined;
  if (isSandboxEnvironment(sandbox)) return sandbox.provider;
  if (typeof sandbox === "function") return getBoundSandboxEnvironment(sandbox)?.provider;
  if (
    typeof sandbox === "object" &&
    sandbox !== null &&
    "environment" in sandbox &&
    isSandboxEnvironment(sandbox.environment)
  ) {
    return sandbox.environment.provider;
  }
  return undefined;
}

export function mapChannelRouteDescriptors(input: {
  readonly agentId: string;
  readonly bindings: Readonly<Record<string, CompiledModuleBinding>>;
  readonly channelSlotSourceIds: Readonly<Record<string, string>>;
  readonly channels: RuntimeAgentDefinition["channels"];
}): ChannelRouteDescriptor[] {
  return resolveChannelsFromConfig(input.channels, input.agentId).map((ch) => {
    const sid = input.channelSlotSourceIds[ch.name] ?? ch.sourceId;
    return {
      ...(ch.adapter?.kind !== undefined && { adapterKind: ch.adapter.kind }),
      ...(ch.cors !== undefined && { cors: ch.cors }),
      exportName: ch.exportName ?? "default",
      kind: "channel",
      ...(ch.manifest !== undefined && { manifest: ch.manifest }),
      logicalPath: input.bindings[sid]?.logicalPath ?? ch.logicalPath,
      method: ch.method,
      name: ch.name,
      sourceId: sid,
      sourceKind: "module",
      urlPath: ch.urlPath,
      ...(ch.vercelConnect !== undefined && { vercelConnect: ch.vercelConnect }),
    };
  });
}

export async function emitStaticManifestArtifacts(input: {
  readonly appRoot: string;
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly hostMetadata: HostBuildMetadata;
  readonly manifest: AgentSourceManifest;
  readonly modelMetadata: ModelMetadata;
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly paths: RuntimeCompilerArtifactPaths;
  readonly publishedPaths: RuntimeCompilerArtifactPaths;
  readonly staticResources: Readonly<Record<string, unknown>>;
  readonly writeToDisk: boolean;
}): Promise<CompileMetadata> {
  const toJson = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
  const diagnosticsArtifact = {
    diagnostics: [...input.diagnostics],
    kind: "eve-compiler-diagnostics" as const,
    summary: summarizeCompilerDiagnostics(input.diagnostics),
    version: 2 as const,
  };
  const [discoveryManifestJson, diagnosticsArtifactJson] = [
    toJson(input.manifest),
    toJson(diagnosticsArtifact),
  ];
  const agentEntrySource = createStaticAgentEntrySource({
    agentEntryPath: input.publishedPaths.agentEntryPath,
    data: "inline",
    hostMetadata: input.hostMetadata,
    nodeSlots: input.nodeSlots,
    staticResources: input.staticResources,
  });
  const metadata = createCompileMetadata({
    agentEntrySource,
    appRoot: input.appRoot,
    diagnosticsArtifactJson,
    diagnosticsSummary: diagnosticsArtifact.summary,
    discoveryManifestJson,
    paths: input.publishedPaths,
  });
  if (input.writeToDisk) {
    await Promise.all([
      mkdir(input.paths.discoveryDirectoryPath, { recursive: true }),
      mkdir(input.paths.compileDirectoryPath, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(input.paths.agentEntryPath, agentEntrySource),
      writeFile(input.paths.diagnosticsPath, diagnosticsArtifactJson),
      writeFile(input.paths.discoveryManifestPath, discoveryManifestJson),
      writeFile(input.paths.compileMetadataPath, toJson(metadata)),
      writeFile(input.paths.modelMetadataPath, toJson(input.modelMetadata)),
      writeFile(
        input.paths.sandboxPreparedArtifactsPath,
        toJson(createSandboxPreparedArtifactsManifest([])),
      ),
    ]);
  }
  return metadata;
}

const slugOf = (p: string): string => basename(p, extname(p));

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
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.every((entry) => isPlainStaticJsonValue(entry, seen));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const s of Object.getOwnPropertySymbols(value)) {
    if (s !== Symbol.for("eve.defined-agent")) return false;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    if (!isPlainStaticJsonValue(v, seen)) return false;
  }
  return true;
}

function isPlainStaticJsonConfig(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    isPlainStaticJsonValue(value)
  );
}

export async function collectStaticNodeSlots(input: {
  readonly allExternals: Set<string>;
  readonly bindings?: Record<string, CompiledModuleBinding>;
  readonly loadNamespace: (sourceId: string) => Promise<ProgrammaticModuleNamespace>;
  readonly nodeId?: string;
  readonly selected: readonly ReturnType<typeof projectSelectedSources>[number][];
  readonly staticResources: Record<string, unknown>;
}) {
  const staticKey = (sourceId: string) => staticResourceKey(input.nodeId, sourceId);
  const loaded = new Map<string, ProgrammaticModuleNamespace>();
  const nodeSkills: MaterializableNodeSkill[] = [];
  const instructions: StaticNodeSlotMap["instructions"][number][] = [];
  const tools: Record<string, string> = {};
  const frameworkDefaultTools: Array<readonly [string, string]> = [];
  const channels: Record<string, string> = {};
  const connections: Record<string, string> = {};
  const hooks: Record<string, string> = {};
  const memory: Record<string, string> = {};
  const schedules: Record<
    string,
    { readonly kind: "module" | "static"; readonly sourceId: string }
  > = {};
  const skills: Record<string, { readonly kind: "module" | "static"; readonly sourceId: string }> =
    {};
  let configSourceId: string | undefined;
  let sandboxSourceId: string | undefined;

  for (const item of input.selected) {
    if (item.candidate.backing.kind === "resource") {
      if (item.kind === "instructions" && item.source.sourceKind === "markdown") {
        input.staticResources[staticKey(item.source.sourceId)] = item.source.definition;
        instructions.push({
          kind: "static",
          slot: canonicalSourceSlot(item.source.logicalPath),
          sourceId: item.source.sourceId,
        });
      } else if (item.kind === "schedule" && item.source.sourceKind === "markdown") {
        input.staticResources[staticKey(item.source.sourceId)] = item.source.definition;
        schedules[slugOf(item.source.logicalPath)] = {
          kind: "static",
          sourceId: item.source.sourceId,
        };
      } else if (item.kind === "skill" && item.source.sourceKind === "markdown") {
        const slug = slugOf(item.source.logicalPath);
        input.staticResources[staticKey(item.source.sourceId)] = item.source.definition;
        skills[slug] = { kind: "static", sourceId: item.source.sourceId };
        nodeSkills.push({
          content: item.source.definition.content,
          description: item.source.definition.description,
          name: slug,
          sourceKind: "markdown",
        });
      } else if (item.kind === "skill" && item.source.sourceKind === "skill-package") {
        const s = item.source;
        const files = await readSkillPackageFiles(s.rootPath);
        const pkg: NamedSkillDefinition = {
          content: s.content,
          ...(s.deferred !== undefined && { deferred: s.deferred }),
          description: s.description,
          ...(Object.keys(files).length > 0 && { files }),
          ...(s.license !== undefined && { license: s.license }),
          ...(s.metadata !== undefined && { metadata: s.metadata }),
          name: s.name,
        };
        input.staticResources[staticKey(s.sourceId)] = pkg;
        skills[s.name] = { kind: "static", sourceId: s.sourceId };
        nodeSkills.push({
          content: s.content,
          description: s.description,
          name: s.name,
          rootPath: s.rootPath,
          sourceKind: "skill-package",
        });
      }
      continue;
    }
    const ns = await input.loadNamespace(item.source.sourceId);
    const resolvedNs =
      item.kind === "channel" && typeof ns.default === "function"
        ? { ...ns, default: await (ns.default as () => Promise<unknown>)() }
        : ns;
    loaded.set(item.source.sourceId, resolvedNs);
    const slug = slugOf(item.source.logicalPath);
    if (item.kind === "config") {
      configSourceId = item.source.sourceId;
      (
        (
          ns.default as
            | { readonly build?: { readonly externalDependencies?: readonly string[] } }
            | undefined
        )?.build?.externalDependencies ?? []
      ).forEach((d) => input.allExternals.add(d));
      if (isPlainStaticJsonConfig(ns.default)) {
        input.staticResources[staticKey(item.source.sourceId)] = ns.default;
        const binding = input.bindings?.[item.source.sourceId];
        if (binding !== undefined) {
          input.bindings![item.source.sourceId] = {
            ...binding,
            usage: { compile: true, runtimeEntry: false },
          };
        }
      }
    } else if (item.kind === "instructions") {
      const def = ns.default;
      const staticInstruction =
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
      if (staticInstruction !== undefined) {
        input.staticResources[staticKey(item.source.sourceId)] = staticInstruction;
        const binding = input.bindings?.[item.source.sourceId];
        if (binding !== undefined) {
          input.bindings![item.source.sourceId] = {
            ...binding,
            usage: { compile: true, runtimeEntry: false },
          };
        }
        instructions.push({
          kind: "static",
          slot: canonicalSourceSlot(item.source.logicalPath),
          sourceId: item.source.sourceId,
        });
      } else {
        instructions.push({
          kind: "module",
          slot: canonicalSourceSlot(item.source.logicalPath),
          sourceId: item.source.sourceId,
        });
      }
    } else if (item.kind === "tool") {
      tools[slug] = item.source.sourceId;
      if (item.candidate.owner.kind === "framework") {
        frameworkDefaultTools.push([slug, item.source.sourceId]);
      }
    } else if (item.kind === "channel") channels[slug] = item.source.sourceId;
    else if (item.kind === "connection")
      connections[item.source.connectionName] = item.source.sourceId;
    else if (item.kind === "hook") hooks[slug] = item.source.sourceId;
    else if (item.kind === "memory") memory[slug] = item.source.sourceId;
    else if (item.kind === "schedule")
      schedules[slug] = { kind: "module", sourceId: item.source.sourceId };
    else if (item.kind === "skill")
      skills[slug] = { kind: "module", sourceId: item.source.sourceId };
    else if (item.kind === "sandbox") sandboxSourceId = item.source.sourceId;
  }

  const configValue =
    configSourceId !== undefined
      ? (loaded.get(configSourceId)?.default as Partial<RuntimeAgentDefinition> | undefined)
      : undefined;
  if (configValue?.defaultTools === false) {
    for (const [slug, sourceId] of frameworkDefaultTools) {
      if (tools[slug] === sourceId) {
        delete tools[slug];
        if (input.bindings !== undefined) delete input.bindings[sourceId];
      }
    }
  }

  const orderedTools: Record<string, string> = {};
  for (const [slug] of frameworkDefaultTools) {
    if (slug !== "agent" && slug in tools) orderedTools[slug] = tools[slug]!;
  }
  if ("agent" in tools && frameworkDefaultTools.some(([slug]) => slug === "agent")) {
    orderedTools.agent = tools.agent!;
  }
  for (const [slug, sourceId] of Object.entries(tools)) {
    if (!(slug in orderedTools)) orderedTools[slug] = sourceId;
  }

  return {
    channels,
    configSourceId,
    connections,
    hooks,
    instructions,
    loaded,
    memory,
    nodeSkills,
    sandboxSourceId,
    schedules,
    skills,
    tools: orderedTools,
  };
}

export function buildStaticNodeSlots(input: {
  readonly collected: Awaited<ReturnType<typeof collectStaticNodeSlots>>;
  readonly disabled: readonly string[];
  readonly fallbackName: string;
  readonly subagents: StaticNodeSlotMap["subagents"];
  readonly workspaceRootEntries: readonly string[];
}): StaticNodeSlotMap {
  const { collected, disabled, fallbackName, subagents, workspaceRootEntries } = input;
  return {
    channels: collected.channels,
    ...(collected.configSourceId !== undefined && { configSourceId: collected.configSourceId }),
    connections: collected.connections,
    ...(disabled.length > 0 && { disabledTools: disabled }),
    hooks: collected.hooks,
    instructions: collected.instructions,
    memory: collected.memory,
    name:
      (collected.configSourceId
        ? (
            collected.loaded.get(collected.configSourceId)
              ?.default as Partial<RuntimeAgentDefinition>
          )?.name
        : undefined) ?? fallbackName,
    ...(collected.sandboxSourceId !== undefined && { sandboxSourceId: collected.sandboxSourceId }),
    schedules: collected.schedules,
    skills: collected.skills,
    subagents,
    tools: collected.tools,
    ...(workspaceRootEntries.length > 0 && { workspaceRootEntries }),
  };
}

export interface ParentScanScope {
  readonly bindings: Readonly<Record<string, CompiledModuleBinding>>;
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly liveLoaders?: ReadonlyMap<
    string,
    () => Promise<import("#compiler/source-graph.js").ProgrammaticModuleNamespace>
  >;
  readonly mountId?: string;
  readonly mounts: ReadonlyMap<
    string,
    import("#compiler/load-binding-namespace.js").ExtensionCompileMount
  >;
  readonly mountSourceIds: ReadonlyMap<string, string>;
  readonly owner: import("#compiler/source-graph.js").AgentSourceOwner;
}

export function createSingleSubagentBinding(sub: {
  readonly owner: import("#compiler/source-graph.js").AgentSourceOwner;
  readonly source: { readonly entryPath: string; readonly logicalPath: string };
}): CompiledModuleBinding {
  return {
    backing: { externalDependencies: [], kind: "filesystem", sourcePath: sub.source.entryPath },
    logicalPath: sub.source.logicalPath,
    owner: sub.owner,
    usage: { compile: true, runtimeEntry: true },
  };
}

export function collectScanBindings(
  candidates: Iterable<import("#compiler/source-graph.js").AgentSourceCandidate>,
): {
  readonly bindings: Record<string, CompiledModuleBinding>;
  readonly descriptorById: Record<
    string,
    import("#compiler/source-graph.js").AgentSourceDescriptor
  >;
} {
  const bindings: Record<string, CompiledModuleBinding> = {};
  const descriptorById: Record<string, import("#compiler/source-graph.js").AgentSourceDescriptor> =
    {};
  for (const c of candidates) {
    descriptorById[c.sourceId] = c;
    if (isAgentModuleCandidate(c)) {
      bindings[c.sourceId] = {
        ...createAgentModuleBinding(c),
        usage: { compile: true, runtimeEntry: true },
      };
    }
  }
  return { bindings, descriptorById };
}

export function assertRootOnlyWorkflowConfig(
  cfg: RuntimeAgentDefinition,
  isRoot: boolean,
  agentId: string,
): void {
  if (!isRoot && cfg.experimental?.workflow?.vm !== undefined) {
    throw new Error(
      `Workflow VM configuration is only supported on the root agent config. Remove "experimental.workflow.vm" from "${agentId}".`,
    );
  }
}

export function createLocalSubagentMetadata(input: {
  readonly childId: string;
  readonly description?: string;
  readonly owner: import("#compiler/source-graph.js").AgentSourceOwner;
  readonly parentNodeId: string;
  readonly source: {
    readonly entryPath: string;
    readonly logicalPath: string;
    readonly rootPath: string;
    readonly sourceId: string;
    readonly subagentId: string;
  };
}): import("#shared/host-metadata.js").HostSubagentMetadata {
  return {
    ...(input.description !== undefined && { description: input.description }),
    entryPath: input.source.entryPath,
    logicalPath: input.source.logicalPath,
    name: input.source.subagentId,
    nodeId: input.childId,
    owner: input.owner,
    parentNodeId: input.parentNodeId,
    rootPath: input.source.rootPath,
    sourceId: input.source.sourceId,
    sourceKind: "module",
  };
}

export function createRemoteAgentMetadataIfRemote(input: {
  readonly binding: CompiledModuleBinding;
  readonly childId: string;
  readonly exportedValue: unknown;
  readonly logicalPath: string;
  readonly owner: CompiledModuleBinding["owner"];
  readonly parentNodeId: string;
  readonly sourceId: string;
  readonly subagentId: string;
}): HostRemoteAgentMetadata | undefined {
  if (!isRemoteAgentDefinition(input.exportedValue)) return undefined;
  return {
    binding: input.binding,
    description: input.exportedValue.description ?? `Remote agent ${input.subagentId}.`,
    logicalPath: input.logicalPath,
    name: input.subagentId,
    nodeId: input.childId,
    owner: input.owner,
    parentNodeId: input.parentNodeId,
    path: input.exportedValue.path ?? "/api/eve",
    sourceId: input.sourceId,
    sourceKind: "module",
    ...(input.exportedValue.tool !== undefined && { tool: input.exportedValue.tool }),
    ...(typeof input.exportedValue.url === "string" && { url: input.exportedValue.url }),
  };
}

export function formatManifestDiagnosticLines(
  diagnostics: readonly CompilerDiagnostic[],
): string[] {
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

export class BuildManifestError extends Error {
  readonly result: BuildManifestResult;
  private constructor(result: BuildManifestResult, message: string) {
    super(message);
    this.name = "BuildManifestError";
    this.result = result;
  }
  static fromDurableArtifacts(result: BuildManifestResult): BuildManifestError {
    const [summary, ...lines] = formatManifestDiagnosticLines(result.diagnostics);
    return new BuildManifestError(
      result,
      [summary, `Diagnostics artifact: ${result.paths.diagnosticsPath}`, ...lines].join("\n"),
    );
  }
  static fromTransientArtifacts(result: BuildManifestResult): BuildManifestError {
    return new BuildManifestError(
      result,
      formatManifestDiagnosticLines(result.diagnostics).join("\n"),
    );
  }
}
