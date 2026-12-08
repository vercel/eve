import { isAbsolute, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { projectDiscoverDiagnostic, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { CompiledAgentNodeManifest, CompiledExtensionMount } from "#compiler/manifest.js";
import {
  memoizeModuleNamespaceFactories,
  type AgentModuleBacking,
  type AgentModuleCandidate,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import {
  discoverBundledExtension,
  type BundledExtensionDescriptor,
} from "#discover/bundled-extension.js";
import { mountRefNamespace } from "#discover/extensions.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import {
  resolveInstalledPackageInfo,
  resolvePackageSourceDirectoryPath,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";

const DEVELOPMENT_EXTENSION_IDS = ["self"] as const;
export type DevelopmentExtensionId = (typeof DEVELOPMENT_EXTENSION_IDS)[number];

export interface DevelopmentExtensionSelection {
  readonly enabled: readonly DevelopmentExtensionId[];
}

const DEV_EXTENSION_REVISION = `eve@${resolveInstalledPackageInfo().version}:development-extensions-v1`;

let descriptorsById: ReadonlyMap<string, BundledExtensionDescriptor> | undefined;
const loadedNamespaces = new Map<string, Promise<ProgrammaticModuleNamespace>>();

function getDescriptorsById(): ReadonlyMap<string, BundledExtensionDescriptor> {
  descriptorsById ??= new Map([
    [
      "self",
      {
        config: { local: { enabled: true } },
        entryPath: resolvePackageSourceFilePath("src/self-modification/extension/extension.ts"),
        importSpecifier: "eve/extensions/self-modification/local",
        namespace: "self",
        sourceDirectory: resolvePackageSourceDirectoryPath("src/self-modification/extension"),
      },
    ],
  ]);
  return descriptorsById;
}

function loadDescriptorNamespace(
  descriptor: BundledExtensionDescriptor,
): Promise<ProgrammaticModuleNamespace> {
  const existing = loadedNamespaces.get(descriptor.namespace);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const { default: extension } = await import(descriptor.importSpecifier);
    return { default: extension(descriptor.config) };
  })().catch((error) => {
    loadedNamespaces.delete(descriptor.namespace);
    throw error;
  });
  loadedNamespaces.set(descriptor.namespace, pending);
  return pending;
}

function isInsideDirectory(filePath: string, directoryPath: string): boolean {
  const rel = relative(directoryPath, filePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function isPrebuiltDevelopmentExtensionSourcePath(
  sourcePath: string,
  namespace: string,
): boolean {
  if (!sourcePath.endsWith(".js") && !sourcePath.endsWith(".mjs")) return false;
  const descriptor = getDescriptorsById().get(namespace);
  return descriptor !== undefined && isInsideDirectory(sourcePath, descriptor.sourceDirectory);
}

export function isPrebuiltDevelopmentExtensionMount(
  node: Pick<CompiledAgentNodeManifest, "bindings">,
  mount: CompiledExtensionMount,
): boolean {
  const descriptor = getDescriptorsById().get(mount.namespace);
  if (descriptor === undefined || !descriptor.entryPath.endsWith(".js")) return false;
  const binding = node.bindings[mount.mountSourceId];
  return (
    binding !== undefined &&
    binding.backing.kind === "programmatic" &&
    binding.backing.registryId === `eve:development-extension:${descriptor.namespace}`
  );
}

export async function loadPrebuiltDevelopmentExtensionModule(
  sourcePath: string,
  namespace: string,
): Promise<ProgrammaticModuleNamespace> {
  const descriptor = getDescriptorsById().get(namespace);
  if (descriptor !== undefined) await loadDescriptorNamespace(descriptor);
  return (await import(pathToFileURL(sourcePath).href)) as ProgrammaticModuleNamespace;
}

export async function loadDevelopmentExtensionProgrammaticModule(
  backing: Extract<AgentModuleBacking, { readonly kind: "programmatic" }>,
): Promise<ProgrammaticModuleNamespace | undefined> {
  const prefix = "eve:development-extension:";
  if (!backing.registryId.startsWith(prefix)) return undefined;
  const namespace = backing.registryId.slice(prefix.length);
  const descriptor = getDescriptorsById().get(namespace);
  if (descriptor === undefined) return undefined;
  if (backing.revision !== DEV_EXTENSION_REVISION) {
    throw new Error(
      `Programmatic source "${backing.registryId}" revision mismatch: artifact requires "${backing.revision}", registry provides "${DEV_EXTENSION_REVISION}".`,
    );
  }
  return memoizeModuleNamespaceFactories(await loadDescriptorNamespace(descriptor));
}

export const defaultDevelopmentExtensions = (): DevelopmentExtensionSelection => ({
  enabled: DEVELOPMENT_EXTENSION_IDS,
});

export const noDevelopmentExtensions = (): DevelopmentExtensionSelection => ({ enabled: [] });

export async function prepareDevelopmentExtensions(input: {
  readonly diagnostics: CompilerDiagnostic[];
  readonly manifest: AgentSourceManifest;
  readonly nodeId: string;
  readonly selection: DevelopmentExtensionSelection;
}): Promise<{
  readonly candidates: readonly AgentModuleCandidate[];
  readonly liveLoaders: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>;
  readonly manifest: AgentSourceManifest;
}> {
  const existingNamespaces = new Set([
    ...input.manifest.extensions.map((ext) => mountRefNamespace(ext.logicalPath)),
    ...input.manifest.resolvedExtensions.map((ext) => ext.namespace),
  ]);
  const existingSpecifiers = new Set(input.manifest.resolvedExtensions.map((ext) => ext.specifier));
  const selected = new Map<string, BundledExtensionDescriptor>();
  const byId = input.selection.enabled.length === 0 ? undefined : getDescriptorsById();

  for (const id of new Set(input.selection.enabled)) {
    const ext = byId?.get(id);
    if (ext === undefined) throw new Error(`Unknown development extension "${id}".`);
    if (existingNamespaces.has(ext.namespace) || existingSpecifiers.has(ext.importSpecifier)) {
      continue;
    }
    existingNamespaces.add(ext.namespace);
    selected.set(ext.namespace, ext);
  }

  const resolvedExtensions = [...input.manifest.resolvedExtensions];
  const candidates: AgentModuleCandidate[] = [];
  const liveLoaders = new Map<string, () => Promise<ProgrammaticModuleNamespace>>();
  for (const descriptor of selected.values()) {
    const discovered = await discoverBundledExtension({ descriptor });
    input.diagnostics.push(
      ...discovered.diagnostics.map((d) => projectDiscoverDiagnostic(d, input.nodeId)),
    );
    resolvedExtensions.push(discovered.mount);
    const decl = discovered.mount.programmaticDeclaration!;
    candidates.push(
      Object.freeze({
        backing: Object.freeze({
          kind: "programmatic" as const,
          moduleId: decl.logicalPath,
          registryId: `eve:development-extension:${descriptor.namespace}`,
          revision: DEV_EXTENSION_REVISION,
        }),
        form: "direct" as const,
        layer: "application" as const,
        logicalPath: decl.logicalPath,
        nodeId: input.nodeId,
        owner: { kind: "application" as const },
        sourceId: decl.sourceId,
      }),
    );
    liveLoaders.set(decl.sourceId, () => loadDescriptorNamespace(descriptor));
  }
  return { candidates, liveLoaders, manifest: { ...input.manifest, resolvedExtensions } };
}
