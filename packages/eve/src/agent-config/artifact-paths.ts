import { join, resolve } from "node:path";

import type { ModelMetadata } from "#models/catalog.js";

export interface RuntimeCompilerArtifactPaths {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly compileDirectoryPath: string;
  readonly compileMetadataPath: string;
  readonly diagnosticsPath: string;
  readonly discoveryDirectoryPath: string;
  readonly discoveryManifestPath: string;
  readonly modelMetadataPath: string;
  readonly sandboxPreparedArtifactsPath: string;
}

export const EMPTY_MODEL_METADATA: ModelMetadata = {
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
};

export function resolveRuntimeCompilerArtifactPaths(
  appRoot: string,
  artifactsRoot?: string,
): RuntimeCompilerArtifactPaths {
  const resolvedAppRoot = resolve(appRoot);
  const eveRoot =
    artifactsRoot === undefined ? join(resolvedAppRoot, ".eve") : resolve(artifactsRoot);
  const discoveryDirectoryPath = join(eveRoot, "discovery");
  const compileDirectoryPath = join(eveRoot, "compile");
  return {
    agentEntryPath: join(compileDirectoryPath, "agent-entry.mjs"),
    appRoot: resolvedAppRoot,
    compileDirectoryPath,
    compileMetadataPath: join(compileDirectoryPath, "compile-metadata.json"),
    diagnosticsPath: join(discoveryDirectoryPath, "diagnostics.json"),
    discoveryDirectoryPath,
    discoveryManifestPath: join(discoveryDirectoryPath, "agent-discovery-manifest.json"),
    modelMetadataPath: join(compileDirectoryPath, "model-metadata.json"),
    sandboxPreparedArtifactsPath: join(compileDirectoryPath, "sandbox-prepared-artifacts.json"),
  };
}
