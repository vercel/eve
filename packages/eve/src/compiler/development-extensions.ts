import { projectDiscoverDiagnostic, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { AgentModuleCandidate, ProgrammaticModuleNamespace } from "#compiler/source-graph.js";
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
    liveLoaders.set(decl.sourceId, async () => {
      const { default: extension } = await import(descriptor.importSpecifier);
      return { default: extension(descriptor.config) };
    });
  }
  return { candidates, liveLoaders, manifest: { ...input.manifest, resolvedExtensions } };
}
