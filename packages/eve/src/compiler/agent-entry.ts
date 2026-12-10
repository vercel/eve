import { posix, win32 } from "node:path";

import { BUNDLE_FORMAT_VERSION } from "#compiler/bundle-format.js";
import {
  bindingMountId,
  type HostBuildMetadata,
  type HostNodeMetadata,
} from "#compiler/host-metadata.js";
import type { CompiledModuleBinding } from "#compiler/source-graph.js";
import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import { bundledNodeDescriptorOf, type BundledNodeDescriptor } from "#runtime/resolve-resources.js";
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

export function createAgentEntrySource(input: {
  readonly agentEntryPath: string;
  readonly data: "factory" | "inline" | "portable";
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly importSpecifierStyle?: "absolute" | "relative";
  readonly programmaticLoaderImportSpecifier?: string;
}): string {
  const fromDirectory = dirnamePath(input.agentEntryPath);
  const style = input.importSpecifierStyle ?? "relative";
  let index = 0;
  let usesProgrammaticLoader = false;

  const scopes = agentEntryNodeIds(input.hostMetadata).map((nodeId) => {
    const nodeMeta = input.hostMetadata.nodes[nodeId];
    if (nodeMeta === undefined) throw new Error(`Missing host metadata for node "${nodeId}".`);
    const mounts = new Map(nodeMeta.extensionMounts.map((m) => [m.mountSourceId, m]));
    const mountSourceIds = new Map(
      nodeMeta.extensionMounts.map((m) => [m.mountId, m.mountSourceId]),
    );
    const rawModules = collectRuntimeModuleBindingsForNode(nodeMeta);
    const bindingNames = new Map(rawModules.map((m) => [m.sourceId, `module_${index++}`] as const));
    const ordered = orderBoundModules(rawModules, (b) =>
      mountSourceIds.get(bindingMountId(b) ?? ""),
    );
    return {
      modules: ordered.map(({ binding, sourceId }) => {
        const bindingName = bindingNames.get(sourceId)!;
        if (binding.backing.kind === "filesystem") {
          const mountId = bindingMountId(binding);
          const specifier =
            createImportSpecifier(fromDirectory, style, binding.backing.sourcePath) +
            (mountId === undefined ? "" : `?eve-mount=${encodeURIComponent(mountId)}`);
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
          const specifier = `${mount.programmaticImport.specifier}?eve-mount=${encodeURIComponent(mount.mountId)}`;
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
      }),
      nodeId,
    };
  });

  const modules = scopes.flatMap((s) => s.modules);
  const imports = modules.flatMap((m) =>
    m.importSpecifier === undefined
      ? []
      : [`import * as imported_${m.bindingName} from ${JSON.stringify(m.importSpecifier)};`],
  );
  const initializers = modules.map((m) => `const ${m.bindingName} = ${m.initializer};`);
  const loaderImport = normalizeEsmImportSpecifier(
    input.programmaticLoaderImportSpecifier ?? "eve/internal/programmatic-source-loader",
  );
  const helperNames = [
    "createBundledAgentEntry",
    ...(modules.length > 0
      ? ["interopAuthoredModuleNamespace", "memoizeModuleNamespaceFactories"]
      : []),
    ...(usesProgrammaticLoader
      ? ["loadFrameworkProgrammaticModule as loadProgrammaticModule"]
      : []),
  ];

  const renderedNodes = renderObjectEntries(
    scopes.map((scope) => ({
      key: scope.nodeId,
      value: `Object.freeze({ ...data.nodes[${JSON.stringify(scope.nodeId)}], modules: ${renderObjectEntries(
        scope.modules.map((m) => ({ key: m.sourceId, value: m.bindingName })),
        3,
      )} })`,
    })),
    2,
  );

  return [
    "// Generated by eve. Do not edit by hand.",
    `import { ${helperNames.join(", ")} } from ${JSON.stringify(loaderImport)};`,
    ...imports,
    "",
    ...initializers,
    ...(initializers.length > 0 ? [""] : []),
    "export const createAgentEntry = (data) =>",
    "  createBundledAgentEntry({",
    "    hostMetadata: data.hostMetadata,",
    `    nodes: ${renderedNodes},`,
    "  });",
    ...(input.data === "inline"
      ? [
          "",
          `export const agentEntry = createAgentEntry(${JSON.stringify(createAgentEntryData(input))});`,
          "",
          "export default agentEntry;",
        ]
      : []),
    ...(input.data === "portable"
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
