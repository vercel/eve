import { posix, win32 } from "node:path";

import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import {
  bindingMountId,
  type HostBuildMetadata,
  type HostNodeMetadata,
} from "#shared/host-metadata.js";
import type { CompiledModuleBinding } from "#compiler/source-graph.js";
import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { tagExtensionMountId } from "#internal/bundler/extension-mount-plugin.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import {
  bundledNodeDescriptorOf,
  type BundledNodeDescriptor,
} from "#compiler/resolve/resources.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { relativizeAppRootPaths } from "#shared/portable-app-root.js";

interface BoundModule {
  readonly binding: CompiledModuleBinding;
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

export interface AgentEntryData {
  readonly hostMetadata: HostBuildMetadata;
  readonly nodes: Readonly<Record<string, Omit<BundledNodeDescriptor, "modules">>>;
}

const agentEntryNodeIds = (hostMetadata: HostBuildMetadata): readonly string[] => [
  ROOT_COMPILED_AGENT_NODE_ID,
  ...hostMetadata.subagents.map((s) => s.nodeId).sort((a, b) => a.localeCompare(b)),
];

export function createAgentEntryData(input: {
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
}): AgentEntryData {
  const nodes = agentEntryNodeIds(input.hostMetadata).map((nodeId) => {
    const node = input.graph.nodesByNodeId.get(nodeId)!;
    const base = bundledNodeDescriptorOf(node);
    if (base === undefined) throw new Error(`Missing bundled descriptor for node "${nodeId}".`);
    const skillsBySourceId = new Map(node.agent.skills.map((s) => [s.sourceId, s]));
    const descriptor = {
      ...base,
      resources: base.resources.map((r) =>
        r.kind === "skill" && r.staticValue !== undefined
          ? { ...r, staticValue: skillsBySourceId.get(r.source.sourceId) ?? r.staticValue }
          : r,
      ),
    };
    return [nodeId, descriptor] as const;
  });
  return { hostMetadata: input.hostMetadata, nodes: Object.fromEntries(nodes) };
}

interface RenderedBoundModule {
  readonly bindingName: string;
  readonly importSpecifier?: string;
  readonly initializer: string;
  readonly sourceId: string;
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

function renderEntryPrelude(input: {
  readonly extraImports?: readonly string[];
  readonly loaderHelper: string;
  readonly loaderImport: string;
  readonly modules: readonly RenderedBoundModule[];
  readonly usesProgrammaticLoader: boolean;
}): readonly string[] {
  const helperNames = [
    input.loaderHelper,
    ...(input.modules.length > 0
      ? ["interopAuthoredModuleNamespace", "memoizeModuleNamespaceFactories"]
      : []),
    ...(input.usesProgrammaticLoader
      ? ["loadFrameworkProgrammaticModule as loadProgrammaticModule"]
      : []),
  ];
  const imports = input.modules.flatMap((m) =>
    m.importSpecifier === undefined
      ? []
      : [`import * as imported_${m.bindingName} from ${JSON.stringify(m.importSpecifier)};`],
  );
  const initializers = input.modules.map((m) => `const ${m.bindingName} = ${m.initializer};`);
  return [
    "// Generated by eve. Do not edit by hand.",
    `import { ${helperNames.join(", ")} } from ${JSON.stringify(normalizeEsmImportSpecifier(input.loaderImport))};`,
    ...(input.extraImports ?? []),
    ...imports,
    "",
    ...initializers,
    ...(initializers.length > 0 ? [""] : []),
  ];
}

export function createAgentEntrySource(input: {
  readonly agentEntryPath: string;
  readonly data: "factory" | "inline";
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly importSpecifierStyle?: "absolute" | "relative";
  readonly programmaticLoaderImportSpecifier?: string;
  readonly sharedRootModules?: {
    readonly importSpecifier: string;
    readonly sourceIds: ReadonlySet<string>;
  };
}): string {
  const fromDirectory = dirnamePath(input.agentEntryPath);
  const style = input.importSpecifierStyle ?? "relative";
  let index = 0;
  let usesProgrammaticLoader = false;
  let usesSharedRootModules = false;

  const scopes = agentEntryNodeIds(input.hostMetadata).map((nodeId) => {
    const nodeMeta = input.hostMetadata.nodes[nodeId];
    if (nodeMeta === undefined) throw new Error(`Missing host metadata for node "${nodeId}".`);
    const allRawModules = collectRuntimeModuleBindingsForNode(nodeMeta);
    const sharedIds =
      nodeId === ROOT_COMPILED_AGENT_NODE_ID ? input.sharedRootModules?.sourceIds : undefined;
    const sharedEntries =
      sharedIds === undefined
        ? []
        : allRawModules
            .filter((m) => sharedIds.has(m.sourceId))
            .map((m) => ({
              key: m.sourceId,
              value: `rootChannelModules[${JSON.stringify(m.sourceId)}]`,
            }));
    if (sharedEntries.length > 0) usesSharedRootModules = true;
    const rendered = renderBoundNodeModules({
      fromDirectory,
      nextBindingName: () => `module_${index++}`,
      nodeMeta,
      rawModules:
        sharedIds === undefined
          ? allRawModules
          : allRawModules.filter((m) => !sharedIds.has(m.sourceId)),
      style,
    });
    if (rendered.usesProgrammaticLoader) usesProgrammaticLoader = true;
    return {
      entries: [
        ...sharedEntries,
        ...rendered.modules.map((m) => ({ key: m.sourceId, value: m.bindingName })),
      ],
      modules: rendered.modules,
      nodeId,
    };
  });

  const modules = scopes.flatMap((s) => s.modules);
  const renderedNodes = renderObjectEntries(
    scopes.map((scope) => ({
      key: scope.nodeId,
      value: `Object.freeze({ ...data.nodes[${JSON.stringify(scope.nodeId)}], modules: ${renderObjectEntries(
        scope.entries,
        3,
      )} })`,
    })),
    2,
  );

  return [
    ...renderEntryPrelude({
      extraImports:
        usesSharedRootModules && input.sharedRootModules !== undefined
          ? [
              `import { rootChannelModules } from ${JSON.stringify(input.sharedRootModules.importSpecifier)};`,
            ]
          : undefined,
      loaderHelper: "createBundledAgentEntry",
      loaderImport:
        input.programmaticLoaderImportSpecifier ?? "eve/internal/programmatic-source-loader",
      modules,
      usesProgrammaticLoader,
    }),
    "export const createAgentEntry = (data) =>",
    "  createBundledAgentEntry({",
    "    hostMetadata: data.hostMetadata,",
    `    nodes: ${renderedNodes},`,
    "  });",
    ...(input.data === "inline"
      ? [
          "",
          `export const bundleFormatVersion = ${BUNDLE_FORMAT_VERSION};`,
          "",
          `export const agentEntryData = ${JSON.stringify(relativizeAppRootPaths(createAgentEntryData(input), input.hostMetadata.appRoot))};`,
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
  const renderedModules = renderObjectEntries(
    modules.map((m) => ({ key: m.sourceId, value: m.bindingName })),
    1,
  );
  return [
    ...renderEntryPrelude({
      extraImports: usesProgrammaticLoader
        ? [
            `import { loadFrameworkProgrammaticModule as loadProgrammaticModule } from ${JSON.stringify(normalizeEsmImportSpecifier(input.programmaticSourceRegistryImportSpecifier ?? "eve/internal/programmatic-source-loader"))};`,
          ]
        : undefined,
      loaderHelper: "resolveBundledRootChannels",
      loaderImport: input.channelsLoaderImportSpecifier,
      modules,
      usesProgrammaticLoader: false,
    }),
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

function renderObjectEntries(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
  depth = 1,
): string {
  if (entries.length === 0) return "Object.freeze({})";
  const indent = "  ".repeat(depth);
  const inner = "  ".repeat(depth + 1);
  return [
    "Object.freeze({",
    entries
      .map((e) => `${inner}${JSON.stringify(e.key)}: ${e.value.replaceAll("\n", `\n${inner}`)}`)
      .join(",\n"),
    `${indent}})`,
  ].join("\n");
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
  if (style === "absolute") return normalizeEsmImportSpecifier(normalized);
  const rel = (
    isWin ? win32.relative(fromDirectory, targetPath) : posix.relative(fromDirectory, targetPath)
  ).replaceAll("\\", "/");
  if (isWinDrive(rel) || rel.startsWith("/")) return normalizeEsmImportSpecifier(rel);
  return rel.startsWith(".") ? rel : `./${rel}`;
}
