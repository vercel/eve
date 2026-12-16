import { discoverAgent } from "#discover/discover-agent.js";
import type { DiscoverDiagnostic } from "#discover/diagnostics.js";
import type { ResolvedExtensionMount } from "#discover/manifest.js";
import { createDiskProjectSource, type ProjectSource } from "#discover/project-source.js";
import { resolveInstalledPackageInfo, resolvePackageRoot } from "#internal/application/package.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

export interface BundledExtensionDescriptor {
  readonly config: JsonObject;
  readonly entryPath: string;
  readonly importSpecifier: string;
  readonly namespace: string;
  readonly sourceDirectory: string;
}

export async function discoverBundledExtension(input: {
  readonly descriptor: BundledExtensionDescriptor;
  readonly source?: ProjectSource;
}): Promise<{
  readonly diagnostics: readonly DiscoverDiagnostic[];
  readonly mount: ResolvedExtensionMount;
}> {
  const packageName = resolveInstalledPackageInfo().name;
  const packageRoot = resolvePackageRoot();
  const config = parseJsonObject(input.descriptor.config);
  const result = await discoverAgent({
    agentRoot: input.descriptor.sourceDirectory,
    appRoot: packageRoot,
    role: "extension",
    source: input.source ?? createDiskProjectSource(),
  });
  const logicalPath = `extensions/${input.descriptor.namespace}.ts`;

  return {
    diagnostics: result.diagnostics,
    mount: {
      externalDependencies: [],
      manifest: result.manifest,
      namespace: input.descriptor.namespace,
      packageName,
      packageRoot,
      programmaticDeclaration: {
        config,
        entryPath: input.descriptor.entryPath,
        importSpecifier: input.descriptor.importSpecifier,
        logicalPath,
        sourceId: `eve:development-extension:${input.descriptor.namespace}:${logicalPath}`,
      },
      sourceRoot: input.descriptor.sourceDirectory,
      specifier: `${packageName}/${input.descriptor.namespace}`,
    },
  };
}
