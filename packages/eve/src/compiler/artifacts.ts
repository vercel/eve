import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

import { createAgentEntrySource } from "#compiler/agent-entry.js";
import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import { buildAgentGraphFromSource } from "#compiler/build-agent-graph.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import {
  projectDiscoverDiagnostic,
  summarizeCompilerDiagnostics,
  type CompilerDiagnostic,
} from "#compiler/diagnostics.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { materializeWorkspaceResources } from "#compiler/workspace-resources.js";
import type { DiscoverDiagnostic, DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import { normalizeLogicalPath } from "#discover/filesystem.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import {
  resolveRuntimeCompilerArtifactPaths as resolveCompilerArtifactPaths,
  type RuntimeCompilerArtifactPaths as CompilerArtifactPaths,
} from "#runtime/loaders/bundled-artifacts.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

const COMPILER_DIAGNOSTICS_ARTIFACT_KIND = "eve-compiler-diagnostics";
const COMPILER_DIAGNOSTICS_ARTIFACT_VERSION = 2;
const MODEL_METADATA_UNAVAILABLE_MESSAGE =
  "The AI Gateway model catalog was unavailable, so this build has no model metadata. " +
  "Runtime model selections that omit modelContextWindowTokens, such as dynamic models and " +
  "ctx.agent() model overrides, fail until you rebuild with network access to " +
  "ai-gateway.vercel.sh or set modelContextWindowTokens on each selection.";

export { resolveCompilerArtifactPaths, type CompilerArtifactPaths };

export interface CompilerArtifactLocations {
  readonly publishedRoot: string;
  readonly writeRoot: string;
}

const sha256 = (content: string): string => createHash("sha256").update(content).digest("hex");
const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const relPath = (appRoot: string, target: string): string =>
  normalizeLogicalPath(relative(resolve(appRoot), target));

export function createCompileMetadata(input: {
  agentEntrySource: string;
  appRoot: string;
  diagnosticsArtifactJson: string;
  diagnosticsSummary: DiscoverDiagnosticsSummary;
  discoveryManifestJson: string;
  paths: CompilerArtifactPaths;
}): CompileMetadata {
  const generator = resolveInstalledPackageInfo();
  const agentEntryHash = sha256(input.agentEntrySource);
  const discoveryManifestHash = sha256(input.discoveryManifestJson);
  const diagnosticsHash = sha256(input.diagnosticsArtifactJson);
  return {
    compile: {
      agentEntry: {
        path: relPath(input.appRoot, input.paths.agentEntryPath),
        sha256: agentEntryHash,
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
      sourceGraphHash: sha256(`${agentEntryHash}:${discoveryManifestHash}:${diagnosticsHash}`),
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
  agentEntrySource: string;
  diagnosticsArtifact: {
    diagnostics: CompilerDiagnostic[];
    kind: typeof COMPILER_DIAGNOSTICS_ARTIFACT_KIND;
    summary: DiscoverDiagnosticsSummary;
    version: typeof COMPILER_DIAGNOSTICS_ARTIFACT_VERSION;
  };
  graph: ResolvedAgentGraphBundle;
  hostMetadata: HostBuildMetadata;
  loadModelMetadata: () => Promise<ModelMetadata>;
  metadata: CompileMetadata;
  modelMetadata?: ModelMetadata;
  moduleGraph: AuthoredModuleGraph;
  paths: CompilerArtifactPaths;
}> {
  const paths = resolveCompilerArtifactPaths(input.appRoot, input.artifactLocations.writeRoot);
  const publishedPaths = resolveCompilerArtifactPaths(
    input.appRoot,
    input.artifactLocations.publishedRoot,
  );
  const diagnostics = input.diagnostics.map((d) =>
    projectDiscoverDiagnostic(d, ROOT_COMPILED_AGENT_NODE_ID),
  );
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(input.manifest.appRoot);
  const built = await buildAgentGraphFromSource(input.manifest, {
    developmentExtensions: input.developmentExtensions,
    diagnostics,
    modelCatalog,
  });
  let modelMetadata: ModelMetadata | undefined;
  if (input.writeToDisk !== false) {
    modelMetadata = await modelCatalog.loadModelMetadata();
    if (modelMetadata.fetchedAt === null) {
      diagnostics.push({
        code: "compile/model-metadata-unavailable",
        message: MODEL_METADATA_UNAVAILABLE_MESSAGE,
        severity: "warning",
        sources: [{ nodeId: ROOT_COMPILED_AGENT_NODE_ID, sourcePath: paths.modelMetadataPath }],
      });
      const updatedSummary = summarizeCompilerDiagnostics(diagnostics);
      for (const node of built.graph.nodesByNodeId.values()) {
        (node.agent.metadata as { diagnosticsSummary: typeof updatedSummary }).diagnosticsSummary =
          { ...updatedSummary };
      }
      (built.hostMetadata as { diagnosticsSummary: typeof updatedSummary }).diagnosticsSummary =
        updatedSummary;
    }
  }
  let memoizedModelMetadata: Promise<ModelMetadata> | undefined =
    modelMetadata === undefined ? undefined : Promise.resolve(modelMetadata);
  const loadModelMetadata = (): Promise<ModelMetadata> =>
    (memoizedModelMetadata ??= modelCatalog.loadModelMetadata().then((resolved) => {
      if (input.writeToDisk === false && resolved.fetchedAt === null) {
        console.warn(
          `Warning [compile/model-metadata-unavailable]: ${MODEL_METADATA_UNAVAILABLE_MESSAGE}\n  source: ${paths.modelMetadataPath}`,
        );
      }
      return resolved;
    }));
  const nodes = [...built.graph.nodesByNodeId.values()];
  const shouldMaterialize =
    input.writeToDisk !== false ||
    nodes.some(
      (n) =>
        n.agent.workspaceResourceRoot.rootEntries.length > 0 ||
        n.agent.skills.some((s) => s.sourceKind === "skill-package"),
    );
  const hostMetadata = shouldMaterialize
    ? await materializeWorkspaceResources({
        compileDirectoryPath: paths.compileDirectoryPath,
        graph: built.graph,
        hostMetadata: built.hostMetadata,
      })
    : built.hostMetadata;
  const diagnosticsArtifact = {
    diagnostics: [...diagnostics],
    kind: COMPILER_DIAGNOSTICS_ARTIFACT_KIND as typeof COMPILER_DIAGNOSTICS_ARTIFACT_KIND,
    summary: summarizeCompilerDiagnostics(diagnostics),
    version: COMPILER_DIAGNOSTICS_ARTIFACT_VERSION as typeof COMPILER_DIAGNOSTICS_ARTIFACT_VERSION,
  };
  const discoveryManifestJson = toJson(input.manifest);
  const diagnosticsArtifactJson = toJson(diagnosticsArtifact);
  const agentEntrySource = createAgentEntrySource({
    agentEntryPath: publishedPaths.agentEntryPath,
    data: "inline",
    graph: built.graph,
    hostMetadata,
  });
  const metadata = createCompileMetadata({
    agentEntrySource,
    appRoot: input.appRoot,
    diagnosticsArtifactJson,
    diagnosticsSummary: diagnosticsArtifact.summary,
    discoveryManifestJson,
    paths: publishedPaths,
  });

  if (input.writeToDisk !== false) {
    await Promise.all([
      mkdir(paths.discoveryDirectoryPath, { recursive: true }),
      mkdir(paths.compileDirectoryPath, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(paths.agentEntryPath, agentEntrySource),
      writeFile(paths.diagnosticsPath, diagnosticsArtifactJson),
      writeFile(paths.discoveryManifestPath, discoveryManifestJson),
      writeFile(paths.compileMetadataPath, toJson(metadata)),
      writeFile(paths.modelMetadataPath, toJson(modelMetadata)),
      writeFile(
        paths.sandboxPreparedArtifactsPath,
        toJson(createSandboxPreparedArtifactsManifest([])),
      ),
    ]);
  }
  return {
    agentEntrySource,
    diagnosticsArtifact,
    graph: built.graph,
    hostMetadata,
    loadModelMetadata,
    metadata,
    modelMetadata,
    moduleGraph: built.moduleGraph,
    paths,
  };
}
