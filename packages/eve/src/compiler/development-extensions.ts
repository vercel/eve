import { isAbsolute, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { projectDiscoverDiagnostic, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { CompiledAgentNodeManifest, CompiledExtensionMount } from "#compiler/manifest.js";
import {
  createBundledExtensionMount,
  type BundledExtensionDescriptor,
  type BundledExtensionMount,
} from "#compiler/bundled-extension.js";
import {
  createAgentSourceRegistry,
  createProgrammaticModuleCandidates,
  type AgentModuleBinding,
  type AgentModuleCandidate,
  type AgentSourceRegistry,
  type ProgrammaticAgentSource,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { discoverBundledExtension } from "#discover/bundled-extension.js";
import { mountRefNamespace } from "#discover/extensions.js";
import {
  resolvePackageSourceDirectoryPath,
  resolvePackageSourceFilePath,
} from "#internal/application/package.js";

const SELF_MODIFICATION_CONFIG = { local: { enabled: true } };

const DEVELOPMENT_EXTENSION_IDS = ["self"] as const;
const DEV_EXTENSION_REGISTRY_PREFIX = "eve:development-extension:";

export type DevelopmentExtensionId = (typeof DEVELOPMENT_EXTENSION_IDS)[number];

export interface DevelopmentExtensionSelection {
  readonly enabled: readonly DevelopmentExtensionId[];
}

let bundledExtensionById: ReadonlyMap<string, BundledExtensionMount> | undefined;
let developmentSourceRegistry: AgentSourceRegistry | undefined;
const mountedDeclarations = new Map<string, Promise<ProgrammaticModuleNamespace>>();

function getBundledExtensionById(): ReadonlyMap<string, BundledExtensionMount> {
  if (bundledExtensionById === undefined) {
    bundledExtensionById = new Map(
      (
        [
          {
            namespace: "self",
            importSpecifier: "eve/extensions/self-modification/local",
            entryPath: resolvePackageSourceFilePath("src/self-modification/extension/extension.ts"),
            config: SELF_MODIFICATION_CONFIG,
            sourceDirectory: resolvePackageSourceDirectoryPath("src/self-modification/extension"),
          },
        ] as const satisfies readonly BundledExtensionDescriptor[]
      )
        .map(createBundledExtensionMount)
        .map((extension) => [extension.namespace, extension]),
    );
  }
  return bundledExtensionById;
}

function isInsideDirectory(filePath: string, directoryPath: string): boolean {
  const rel = relative(directoryPath, filePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function isPrebuiltDevelopmentExtensionSourcePath(sourcePath: string): boolean {
  if (!sourcePath.endsWith(".js") && !sourcePath.endsWith(".mjs")) return false;
  for (const extension of getBundledExtensionById().values()) {
    if (isInsideDirectory(sourcePath, extension.sourceRoot)) return true;
  }
  return false;
}

export function isPrebuiltDevelopmentExtensionMount(
  node: Pick<CompiledAgentNodeManifest, "bindings">,
  mount: CompiledExtensionMount,
): boolean {
  const binding = node.bindings[mount.mountSourceId];
  if (
    binding === undefined ||
    binding.backing.kind !== "programmatic" ||
    !binding.backing.registryId.startsWith(DEV_EXTENSION_REGISTRY_PREFIX)
  ) {
    return false;
  }
  const extension = getBundledExtensionById().get(mount.namespace);
  return extension !== undefined && extension.entryPath.endsWith(".js");
}

export async function ensureDevelopmentExtensionMounted(
  namespace: string,
): Promise<ProgrammaticModuleNamespace | undefined> {
  const extension = getBundledExtensionById().get(namespace);
  if (extension === undefined) return undefined;
  let loaded = mountedDeclarations.get(namespace);
  if (loaded === undefined) {
    loaded = (async () => {
      const { default: define } = await import(extension.importSpecifier);
      return { default: define(extension.config) };
    })();
    mountedDeclarations.set(namespace, loaded);
  }
  return await loaded;
}

export async function loadDevelopmentExtensionDeclaration(
  backing: Extract<AgentModuleBinding["backing"], { readonly kind: "programmatic" }>,
): Promise<ProgrammaticModuleNamespace | undefined> {
  if (!backing.registryId.startsWith(DEV_EXTENSION_REGISTRY_PREFIX)) return undefined;
  const namespace = backing.registryId.slice(DEV_EXTENSION_REGISTRY_PREFIX.length);
  return await ensureDevelopmentExtensionMounted(namespace);
}

export async function loadPrebuiltDevelopmentExtensionModule(
  sourcePath: string,
  namespace: string,
): Promise<ProgrammaticModuleNamespace> {
  await ensureDevelopmentExtensionMounted(namespace);
  return (await import(pathToFileURL(sourcePath).href)) as ProgrammaticModuleNamespace;
}

export function getDevelopmentExtensionSourceRegistry(): AgentSourceRegistry {
  developmentSourceRegistry ??= createAgentSourceRegistry([], {
    extensionDeclarations: [...getBundledExtensionById().values()].map(
      (extension): ProgrammaticAgentSource => extension.declaration,
    ),
  });
  return developmentSourceRegistry;
}

const DEFAULT_DEVELOPMENT_EXTENSION_IDS: readonly DevelopmentExtensionId[] =
  DEVELOPMENT_EXTENSION_IDS;
const NO_DEVELOPMENT_EXTENSION_IDS: readonly DevelopmentExtensionId[] = [];

export function defaultDevelopmentExtensions(): DevelopmentExtensionSelection {
  return { enabled: DEFAULT_DEVELOPMENT_EXTENSION_IDS };
}

export function noDevelopmentExtensions(): DevelopmentExtensionSelection {
  return { enabled: NO_DEVELOPMENT_EXTENSION_IDS };
}

export async function prepareDevelopmentExtensions(input: {
  readonly diagnostics: CompilerDiagnostic[];
  readonly manifest: AgentSourceManifest;
  readonly nodeId: string;
  readonly selection: DevelopmentExtensionSelection;
}): Promise<{
  readonly candidates: readonly AgentModuleCandidate[];
  readonly manifest: AgentSourceManifest;
}> {
  const existingNamespaces = new Set([
    ...input.manifest.extensions.map((extension) => mountRefNamespace(extension.logicalPath)),
    ...input.manifest.resolvedExtensions.map((extension) => extension.namespace),
  ]);
  const existingSpecifiers = new Set(
    input.manifest.resolvedExtensions.map((extension) => extension.specifier),
  );
  const selected = new Map<string, BundledExtensionMount>();
  const extensionsById =
    input.selection.enabled.length === 0 ? undefined : getBundledExtensionById();

  for (const id of new Set(input.selection.enabled)) {
    const extension = extensionsById?.get(id);
    if (extension === undefined) throw new Error(`Unknown development extension "${id}".`);
    const existing = selected.get(extension.namespace);
    if (existing !== undefined && existing !== extension) {
      throw new Error(
        `Development extensions use namespace "${extension.namespace}" more than once.`,
      );
    }
    if (
      existingNamespaces.has(extension.namespace) ||
      existingSpecifiers.has(extension.importSpecifier)
    ) {
      continue;
    }
    existingNamespaces.add(extension.namespace);
    selected.set(extension.namespace, extension);
  }

  const resolvedExtensions = [...input.manifest.resolvedExtensions];
  const candidates: AgentModuleCandidate[] = [];
  for (const extension of selected.values()) {
    const discovered = await discoverBundledExtension({ mount: extension });
    input.diagnostics.push(
      ...discovered.diagnostics.map((diagnostic) =>
        projectDiscoverDiagnostic(diagnostic, input.nodeId),
      ),
    );
    resolvedExtensions.push(discovered.mount);
    candidates.push(
      ...createProgrammaticModuleCandidates({
        layer: "framework-default",
        nodeId: input.nodeId,
        owner: { feature: extension.declaration.id, kind: "framework" },
        registration: { applyTo: "root", source: extension.declaration },
      }).map((candidate) => ({
        ...candidate,
        backing: { ...candidate.backing, mountId: `extensions/${extension.namespace}` },
      })),
    );
  }

  return {
    candidates,
    manifest: {
      ...input.manifest,
      resolvedExtensions,
    },
  };
}
