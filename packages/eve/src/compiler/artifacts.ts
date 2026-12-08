import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#compiler/artifact-contract.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import {
  projectDiscoverDiagnostic,
  summarizeCompilerDiagnostics,
  type CompilerDiagnostic,
} from "#compiler/diagnostics.js";
import { ROOT_COMPILED_AGENT_NODE_ID, type CompiledAgentManifest } from "#compiler/manifest.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { createCompiledModuleMapSource } from "#compiler/module-map.js";
import { compileAgentManifestWithModuleGraph } from "#compiler/normalize-manifest.js";
import { materializeWorkspaceResources } from "#compiler/workspace-resources.js";
import type { DiscoverDiagnostic, DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

const COMPILER_DIAGNOSTICS_ARTIFACT_KIND = "eve-compiler-diagnostics";
const COMPILER_DIAGNOSTICS_ARTIFACT_VERSION = 2;

export interface CompilerArtifactPaths {
  appRoot: string;
  compiledManifestPath: string;
  compileDirectoryPath: string;
  compileMetadataPath: string;
  diagnosticsPath: string;
  discoveryManifestPath: string;
  discoveryDirectoryPath: string;
  modelMetadataPath: string;
  moduleMapPath: string;
  sandboxPreparedArtifactsPath: string;
}

export interface CompilerArtifactLocations {
  readonly publishedRoot: string;
  readonly writeRoot: string;
}

export const resolveCompilerArtifactPaths = (appRoot: string): CompilerArtifactPaths =>
  resolveCompilerArtifactPathsAt(appRoot, join(resolve(appRoot), ".eve"));

function resolveCompilerArtifactPathsAt(
  appRoot: string,
  artifactsRoot: string,
): CompilerArtifactPaths {
  const resolvedAppRoot = resolve(appRoot);
  const resolvedRoot = resolve(artifactsRoot);
  const discoveryDirectoryPath = join(resolvedRoot, "discovery");
  const compileDirectoryPath = join(resolvedRoot, "compile");
  return {
    appRoot: resolvedAppRoot,
    compileDirectoryPath,
    compileMetadataPath: join(compileDirectoryPath, "compile-metadata.json"),
    compiledManifestPath: join(compileDirectoryPath, "compiled-agent-manifest.json"),
    diagnosticsPath: join(discoveryDirectoryPath, "diagnostics.json"),
    discoveryDirectoryPath,
    discoveryManifestPath: join(discoveryDirectoryPath, "agent-discovery-manifest.json"),
    modelMetadataPath: join(compileDirectoryPath, "model-metadata.json"),
    moduleMapPath: join(compileDirectoryPath, "module-map.mjs"),
    sandboxPreparedArtifactsPath: join(compileDirectoryPath, "sandbox-prepared-artifacts.json"),
  };
}

const sha256 = (content: string): string => createHash("sha256").update(content).digest("hex");
const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const relPath = (appRoot: string, target: string): string =>
  normalizeLogicalPath(relative(resolve(appRoot), target));

export function createCompileMetadata(input: {
  appRoot: string;
  compiledManifestJson: string;
  diagnosticsArtifactJson: string;
  diagnosticsSummary: DiscoverDiagnosticsSummary;
  discoveryManifestJson: string;
  moduleMapSource: string;
  paths: CompilerArtifactPaths;
}): CompileMetadata {
  const generator = resolveInstalledPackageInfo();
  const compiledManifestHash = sha256(input.compiledManifestJson);
  const discoveryManifestHash = sha256(input.discoveryManifestJson);
  const diagnosticsHash = sha256(input.diagnosticsArtifactJson);
  const moduleMapHash = sha256(input.moduleMapSource);
  return {
    compile: {
      manifest: {
        path: relPath(input.appRoot, input.paths.compiledManifestPath),
        sha256: compiledManifestHash,
      },
      moduleMap: {
        path: relPath(input.appRoot, input.paths.moduleMapPath),
        sha256: moduleMapHash,
      },
    },
    discovery: {
      diagnostics: {
        path: relPath(input.appRoot, input.paths.diagnosticsPath),
        sha256: diagnosticsHash,
      },
      manifest: {
        path: relPath(input.appRoot, input.paths.discoveryManifestPath),
        sha256: discoveryManifestHash,
      },
      sourceGraphHash: sha256(
        `${compiledManifestHash}:${discoveryManifestHash}:${diagnosticsHash}:${moduleMapHash}`,
      ),
      summary: input.diagnosticsSummary,
    },
    generator: { name: generator.name, version: generator.version },
    kind: COMPILE_METADATA_KIND,
    status: input.diagnosticsSummary.errors > 0 ? "failed" : "ready",
    version: COMPILE_METADATA_VERSION,
  };
}

export async function writeCompilerArtifacts(input: {
  appRoot: string;
  artifactLocations: CompilerArtifactLocations;
  developmentExtensions?: DevelopmentExtensionSelection;
  diagnostics: readonly DiscoverDiagnostic[];
  manifest: AgentSourceManifest;
  writeToDisk?: boolean;
}): Promise<{
  compiledManifest: CompiledAgentManifest;
  diagnosticsArtifact: {
    diagnostics: CompilerDiagnostic[];
    kind: typeof COMPILER_DIAGNOSTICS_ARTIFACT_KIND;
    summary: DiscoverDiagnosticsSummary;
    version: typeof COMPILER_DIAGNOSTICS_ARTIFACT_VERSION;
  };
  metadata: CompileMetadata;
  modelMetadata: ModelMetadata;
  moduleGraph: AuthoredModuleGraph;
  moduleMapSource: string;
  paths: CompilerArtifactPaths;
}> {
  const paths = resolveCompilerArtifactPathsAt(input.appRoot, input.artifactLocations.writeRoot);
  const publishedPaths = resolveCompilerArtifactPathsAt(
    input.appRoot,
    input.artifactLocations.publishedRoot,
  );
  const diagnostics = input.diagnostics.map((d) =>
    projectDiscoverDiagnostic(d, ROOT_COMPILED_AGENT_NODE_ID),
  );
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(input.manifest.appRoot);
  if ((await modelCatalog.loadModelMetadata()).fetchedAt === null) {
    diagnostics.push({
      code: "compile/model-metadata-unavailable",
      message:
        "The AI Gateway model catalog was unavailable, so this build has no model metadata. " +
        "Runtime model selections that omit modelContextWindowTokens, such as dynamic models and " +
        "ctx.agent() model overrides, fail until you rebuild with network access to " +
        "ai-gateway.vercel.sh or set modelContextWindowTokens on each selection.",
      severity: "warning",
      sources: [{ nodeId: ROOT_COMPILED_AGENT_NODE_ID, sourcePath: paths.modelMetadataPath }],
    });
  }
  const compiled = await compileAgentManifestWithModuleGraph(input.manifest, {
    developmentExtensions: input.developmentExtensions,
    diagnostics,
    modelCatalog,
  });
  const nodes = [compiled.manifest, ...compiled.manifest.subagents.map((s) => s.agent)];
  const shouldMaterialize =
    input.writeToDisk !== false ||
    nodes.some(
      (n) =>
        n.workspaceResourceRoot !== undefined ||
        n.skills.some((s) => s.sourceKind === "skill-package"),
    );
  const compiledManifest = shouldMaterialize
    ? await materializeWorkspaceResources({
        compileDirectoryPath: paths.compileDirectoryPath,
        manifest: compiled.manifest,
      })
    : compiled.manifest;
  const modelMetadata = await modelCatalog.loadModelMetadata();
  const diagnosticsArtifact = {
    diagnostics: [...diagnostics],
    kind: COMPILER_DIAGNOSTICS_ARTIFACT_KIND as typeof COMPILER_DIAGNOSTICS_ARTIFACT_KIND,
    summary: summarizeCompilerDiagnostics(diagnostics),
    version: COMPILER_DIAGNOSTICS_ARTIFACT_VERSION as typeof COMPILER_DIAGNOSTICS_ARTIFACT_VERSION,
  };
  const compiledManifestJson = toJson(compiledManifest);
  const discoveryManifestJson = toJson(input.manifest);
  const diagnosticsArtifactJson = toJson(diagnosticsArtifact);
  const moduleMapSource = createCompiledModuleMapSource({
    manifest: compiledManifest,
    moduleMapPath: publishedPaths.moduleMapPath,
  });
  const metadata = createCompileMetadata({
    appRoot: input.appRoot,
    compiledManifestJson,
    diagnosticsArtifactJson,
    diagnosticsSummary: diagnosticsArtifact.summary,
    discoveryManifestJson,
    moduleMapSource,
    paths: publishedPaths,
  });

  if (input.writeToDisk !== false) {
    await Promise.all([
      mkdir(paths.discoveryDirectoryPath, { recursive: true }),
      mkdir(paths.compileDirectoryPath, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(paths.compiledManifestPath, compiledManifestJson),
      writeFile(paths.diagnosticsPath, diagnosticsArtifactJson),
      writeFile(paths.discoveryManifestPath, discoveryManifestJson),
      writeFile(paths.moduleMapPath, moduleMapSource),
      writeFile(paths.compileMetadataPath, toJson(metadata)),
      writeFile(paths.modelMetadataPath, toJson(modelMetadata)),
      writeFile(
        paths.sandboxPreparedArtifactsPath,
        toJson(createSandboxPreparedArtifactsManifest([])),
      ),
    ]);
  }
  return {
    compiledManifest,
    diagnosticsArtifact,
    metadata,
    modelMetadata,
    moduleGraph: compiled.moduleGraph,
    moduleMapSource,
    paths,
  };
}
