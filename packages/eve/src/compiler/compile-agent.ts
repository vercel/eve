import { join } from "node:path";

import type { CompileMetadata } from "#compiler/artifact-contract.js";
import {
  writeCompilerArtifacts,
  type CompilerArtifactLocations,
  type CompilerArtifactPaths,
} from "#compiler/artifacts.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import { summarizeCompilerDiagnostics, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { CompiledAgentManifest } from "#compiler/manifest.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { resolveDiscoveryProject, type ResolvedDiscoveryProject } from "#discover/project.js";
import { createDiskProjectSource, type ProjectSource } from "#discover/project-source.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { ModelMetadata } from "#internal/model-catalog.js";

export interface CompileAgentResult {
  diagnostics: CompilerDiagnostic[];
  manifest: CompiledAgentManifest;
  metadata: CompileMetadata;
  modelMetadata?: ModelMetadata;
  paths: CompilerArtifactPaths;
  project: ResolvedDiscoveryProject;
}

export class CompileAgentError extends Error {
  readonly result: CompileAgentResult;

  private constructor(result: CompileAgentResult, message: string) {
    super(message);
    this.name = "CompileAgentError";
    this.result = result;
  }

  static fromDurableArtifacts(result: CompileAgentResult): CompileAgentError {
    const [summary, ...diagnostics] = formatCompileAgentErrorLines(result.diagnostics);
    return new CompileAgentError(
      result,
      [summary, `Diagnostics artifact: ${result.paths.diagnosticsPath}`, ...diagnostics].join("\n"),
    );
  }

  static fromTransientArtifacts(result: CompileAgentResult): CompileAgentError {
    return new CompileAgentError(
      result,
      formatCompileAgentErrorLines(result.diagnostics).join("\n"),
    );
  }
}

export async function compileAgent(
  input: {
    developmentExtensions?: DevelopmentExtensionSelection;
    source?: ProjectSource;
    startPath?: string;
  } = {},
): Promise<CompileAgentResult> {
  const source = input.source ?? createDiskProjectSource();
  const project = await resolveDiscoveryProject(input.startPath, { source });
  const discovered = await discoverAgent({ ...project, source });
  const artifactsRoot = join(project.appRoot, ".eve");
  const written = await writeCompilerArtifacts({
    appRoot: project.appRoot,
    artifactLocations: { publishedRoot: artifactsRoot, writeRoot: artifactsRoot },
    developmentExtensions: input.developmentExtensions,
    diagnostics: discovered.diagnostics,
    manifest: discovered.manifest,
  });
  return finishAgentCompilation(
    {
      diagnostics: written.diagnosticsArtifact.diagnostics,
      manifest: written.compiledManifest,
      metadata: written.metadata,
      modelMetadata: written.modelMetadata,
      paths: written.paths,
      project,
    },
    CompileAgentError.fromDurableArtifacts,
  );
}

export async function compileAgentInWorkspace(input: {
  readonly artifactLocations: CompilerArtifactLocations;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly startPath: string;
  readonly writeToDisk?: boolean;
}): Promise<{
  readonly compileResult: CompileAgentResult;
  readonly moduleGraph: AuthoredModuleGraph;
}> {
  const source = createDiskProjectSource();
  const project = await resolveDiscoveryProject(input.startPath, { source });
  const discovered = await discoverAgent({ ...project, source });
  const written = await writeCompilerArtifacts({
    appRoot: project.appRoot,
    artifactLocations: input.artifactLocations,
    developmentExtensions: input.developmentExtensions,
    diagnostics: discovered.diagnostics,
    manifest: discovered.manifest,
    writeToDisk: input.writeToDisk,
  });
  return {
    compileResult: finishAgentCompilation(
      {
        diagnostics: written.diagnosticsArtifact.diagnostics,
        manifest: written.compiledManifest,
        metadata: written.metadata,
        modelMetadata: written.modelMetadata,
        paths: written.paths,
        project,
      },
      CompileAgentError.fromTransientArtifacts,
    ),
    moduleGraph: written.moduleGraph,
  };
}

function finishAgentCompilation(
  result: CompileAgentResult,
  createError: (result: CompileAgentResult) => CompileAgentError,
): CompileAgentResult {
  if (result.diagnostics.some((d) => d.severity === "error")) throw createError(result);
  for (const w of result.diagnostics) {
    if (w.severity === "warning") {
      console.warn(`Warning [${w.code}]: ${w.message}\n  source: ${formatSources(w)}`);
    }
  }
  return result;
}

function formatCompileAgentErrorLines(diagnostics: readonly CompilerDiagnostic[]): string[] {
  const summary = summarizeCompilerDiagnostics(diagnostics);
  const lines = [
    `Discovery failed with ${summary.errors} error(s) and ${summary.warnings} warning(s).`,
  ];
  if (diagnostics.length === 0) return lines;
  lines.push("Discovery diagnostics:");
  for (const d of diagnostics) {
    lines.push(
      `- ${d.severity === "error" ? "Error" : "Warning"}: ${d.message}`,
      `  source: ${formatSources(d)}`,
    );
  }
  return lines;
}

const formatSources = (d: CompilerDiagnostic): string =>
  d.sources.map((s) => s.sourcePath ?? s.logicalPath ?? s.sourceId ?? s.nodeId).join(", ");
