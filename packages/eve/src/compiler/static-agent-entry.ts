import { posix, win32 } from "node:path";

import type { StaticAgentEntryData, StaticNodeSlotMap } from "#compiler/assemble-agent-config.js";
import type { CompiledModuleBinding } from "#compiler/source-graph.js";
import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { tagExtensionMountId } from "#internal/bundler/extension-mount-plugin.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import {
  bindingMountId,
  type HostBuildMetadata,
  type HostNodeMetadata,
} from "#shared/host-metadata.js";
import { relativizeAppRootPaths } from "#shared/portable-app-root.js";

export type { StaticAgentEntryData, StaticNodeSlotMap };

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
    if (remote.binding.usage.runtimeEntry && !modules.has(remote.sourceId)) {
      modules.set(remote.sourceId, remote.binding);
    }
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
  const required = new Set<string>();
  const add = (sourceId: string): void => {
    if (required.has(sourceId)) return;
    const binding = nodeMeta.bindings[sourceId];
    if (binding === undefined || !binding.usage.runtimeEntry) return;
    required.add(sourceId);
    const mountSourceId = mountSourceIds.get(bindingMountId(binding) ?? "");
    if (mountSourceId !== undefined && mountSourceId !== sourceId) add(mountSourceId);
  };
  for (const route of nodeMeta.channelRoutes.effective) add(route.sourceId);
  return [...required]
    .sort((a, b) => a.localeCompare(b))
    .map((sourceId) => ({ binding: nodeMeta.bindings[sourceId]!, sourceId }));
}

export const createStaticAgentEntryData = (input: StaticAgentEntryData): StaticAgentEntryData => ({
  hostMetadata: input.hostMetadata,
  nodeSlots: input.nodeSlots,
  staticResources: input.staticResources,
});

const moduleLines = (modules: readonly RenderedBoundModule[]) => ({
  imports: modules.flatMap((m) =>
    m.importSpecifier === undefined
      ? []
      : [`import * as imported_${m.bindingName} from ${JSON.stringify(m.importSpecifier)};`],
  ),
  initializers: modules.map((m) => `const ${m.bindingName} = ${m.initializer};`),
});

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
  const nodeModuleEntries: string[] = [];
  const channelRefs: (readonly [string, string])[] = [];

  for (const nodeId of nodeIds) {
    const nodeMeta = input.hostMetadata.nodes[nodeId];
    if (nodeMeta === undefined) throw new Error(`Missing host metadata for node "${nodeId}".`);
    const sharedIds =
      nodeId === ROOT_COMPILED_AGENT_NODE_ID ? input.sharedRootModules?.sourceIds : undefined;
    const rawModules: BoundModule[] = [];
    const pairs: (readonly [string, string])[] = [];
    for (const m of collectRuntimeModuleBindingsForNode(nodeMeta)) {
      if (sharedIds?.has(m.sourceId)) {
        usesSharedRootModules = true;
        pairs.push([m.sourceId, `rootChannelModules[${JSON.stringify(m.sourceId)}]`]);
      } else {
        rawModules.push(m);
      }
    }
    const rendered = renderBoundNodeModules(
      fromDirectory,
      () => `module_${index++}`,
      nodeMeta,
      rawModules,
      style,
    );
    usesProgrammaticLoader ||= rendered.usesProgrammaticLoader;
    for (const m of rendered.modules) {
      allModules.push(m);
      pairs.push([m.sourceId, m.bindingName]);
    }
    nodeModuleEntries.push(
      `  ${JSON.stringify(nodeId)}: { ${pairs.map(([id, expr]) => `${JSON.stringify(id)}: ${expr}`).join(", ")} },`,
    );
    const present = new Set(pairs.map(([id]) => id));
    for (const sid of Object.values(input.nodeSlots[nodeId]?.channels ?? {})) {
      if (present.has(sid)) channelRefs.push([nodeId, sid]);
    }
  }

  const helperNames = [
    "assembleStaticAgentEntry",
    ...(channelRefs.length > 0 ? ["resolveEntryChannelModules"] : []),
    ...(allModules.length > 0
      ? ["interopAuthoredModuleNamespace", "memoizeModuleNamespaceFactories"]
      : []),
    ...(usesProgrammaticLoader
      ? ["loadFrameworkProgrammaticModule as loadProgrammaticModule"]
      : []),
  ];
  const loaderImport =
    input.programmaticLoaderImportSpecifier ?? "eve/internal/programmatic-source-loader";
  const { imports, initializers } = moduleLines(allModules);
  const modulesLiteral = `{\n${nodeModuleEntries.join("\n")}\n}`;

  return [
    "// Generated by eve. Do not edit by hand.",
    `import { ${helperNames.join(", ")} } from ${JSON.stringify(normalizeEsmImportSpecifier(loaderImport))};`,
    ...(usesSharedRootModules && input.sharedRootModules !== undefined
      ? [
          `import { rootChannelModules } from ${JSON.stringify(input.sharedRootModules.importSpecifier)};`,
        ]
      : []),
    ...imports,
    "",
    ...initializers,
    channelRefs.length > 0
      ? `const modulesByNode = await resolveEntryChannelModules(${modulesLiteral}, ${JSON.stringify(channelRefs)});`
      : `const modulesByNode = ${modulesLiteral};`,
    "",
    "export const createAgentEntry = (data) => assembleStaticAgentEntry(data, modulesByNode);",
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
  const nodeMeta = input.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID];
  if (nodeMeta === undefined) {
    throw new Error(`Missing host metadata for node "${ROOT_COMPILED_AGENT_NODE_ID}".`);
  }
  let index = 0;
  const { modules, usesProgrammaticLoader } = renderBoundNodeModules(
    dirnamePath(input.agentEntryPath),
    () => `channel_module_${index++}`,
    nodeMeta,
    collectRootChannelModuleBindings(nodeMeta),
    input.importSpecifierStyle ?? "relative",
  );
  const { imports, initializers } = moduleLines(modules);
  const helperNames = [
    "resolveBundledRootChannels",
    ...(modules.length > 0
      ? ["interopAuthoredModuleNamespace", "memoizeModuleNamespaceFactories"]
      : []),
  ];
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
    `    effectiveRoutes: data.hostMetadata.nodes[${JSON.stringify(ROOT_COMPILED_AGENT_NODE_ID)}].channelRoutes.effective,`,
    "    modules: rootChannelModules,",
    "  });",
    "",
  ].join("\n");
}

function renderBoundNodeModules(
  fromDirectory: string,
  nextBindingName: () => string,
  nodeMeta: HostNodeMetadata,
  rawModules: readonly BoundModule[],
  style: "absolute" | "relative",
): { readonly modules: readonly RenderedBoundModule[]; readonly usesProgrammaticLoader: boolean } {
  const mounts = new Map(nodeMeta.extensionMounts.map((m) => [m.mountSourceId, m]));
  const mountSourceIds = new Map(nodeMeta.extensionMounts.map((m) => [m.mountId, m.mountSourceId]));
  const bindingNames = new Map(rawModules.map((m) => [m.sourceId, nextBindingName()] as const));
  const ordered = orderBoundModules(rawModules, (b) => mountSourceIds.get(bindingMountId(b) ?? ""));
  let usesProgrammaticLoader = false;
  const modules = ordered.map(({ binding, sourceId }): RenderedBoundModule => {
    const bindingName = bindingNames.get(sourceId)!;
    if (binding.backing.kind === "filesystem") {
      const mountId = bindingMountId(binding);
      const base = createImportSpecifier(fromDirectory, style, binding.backing.sourcePath);
      const specifier = mountId === undefined ? base : tagExtensionMountId(base, mountId);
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
  const byId = new Map(modules.map((m) => [m.sourceId, m]));
  const ordered: BoundModule[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (m: BoundModule): void => {
    if (visited.has(m.sourceId)) return;
    if (visiting.has(m.sourceId))
      throw new Error(`Compiled module dependency cycle includes "${m.sourceId}".`);
    visiting.add(m.sourceId);
    const depId = mountSourceId?.(m.binding);
    const dep = depId !== undefined && depId !== m.sourceId ? byId.get(depId) : undefined;
    if (dep !== undefined) visit(dep);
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
