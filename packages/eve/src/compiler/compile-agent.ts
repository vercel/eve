import { join } from "node:path";

import type { CompileMetadata } from "#shared/compile-artifact.js";
import {
  writeCompilerArtifacts,
  type CompilerArtifactLocations,
  type CompilerArtifactPaths,
} from "#compiler/artifacts.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import { summarizeCompilerDiagnostics, type CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { resolveDiscoveryProject, type ResolvedDiscoveryProject } from "#discover/project.js";
import { createDiskProjectSource, type ProjectSource } from "#discover/project-source.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";

export interface CompileAgentResult {
  diagnostics: CompilerDiagnostic[];
  graph: ResolvedAgentGraphBundle;
  hostMetadata: HostBuildMetadata;
  loadModelMetadata?: () => Promise<ModelMetadata>;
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
    const [summary, ...diagnostics] = formatErrorLines(result.diagnostics);
    return new CompileAgentError(
      result,
      [summary, `Diagnostics artifact: ${result.paths.diagnosticsPath}`, ...diagnostics].join("\n"),
    );
  }

  static fromTransientArtifacts(result: CompileAgentResult): CompileAgentError {
    return new CompileAgentError(result, formatErrorLines(result.diagnostics).join("\n"));
  }
}

export async function compileAgent(
  input: {
    developmentExtensions?: DevelopmentExtensionSelection;
    source?: ProjectSource;
    startPath?: string;
  } = {},
): Promise<CompileAgentResult> {
  return (await runCompile(input, CompileAgentError.fromDurableArtifacts)).compileResult;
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
  return await runCompile(input, CompileAgentError.fromTransientArtifacts);
}

async function runCompile(
  input: {
    readonly artifactLocations?: CompilerArtifactLocations;
    readonly developmentExtensions?: DevelopmentExtensionSelection;
    readonly source?: ProjectSource;
    readonly startPath?: string;
    readonly writeToDisk?: boolean;
  },
  createError: (result: CompileAgentResult) => CompileAgentError,
) {
  const source = input.source ?? createDiskProjectSource();
  const project = await resolveDiscoveryProject(input.startPath, { source });
  const discovered = await discoverAgent({ ...project, source });
  const defaultRoot = join(project.appRoot, ".eve");
  const written = await writeCompilerArtifacts({
    appRoot: project.appRoot,
    artifactLocations: input.artifactLocations ?? {
      publishedRoot: defaultRoot,
      writeRoot: defaultRoot,
    },
    developmentExtensions: input.developmentExtensions,
    diagnostics: discovered.diagnostics,
    manifest: discovered.manifest,
    writeToDisk: input.writeToDisk,
  });
  const compileResult: CompileAgentResult = {
    diagnostics: written.diagnosticsArtifact.diagnostics,
    graph: written.graph,
    hostMetadata: written.hostMetadata,
    loadModelMetadata: written.loadModelMetadata,
    metadata: written.metadata,
    modelMetadata: written.modelMetadata,
    paths: written.paths,
    project,
  };
  if (compileResult.diagnostics.some((d) => d.severity === "error")) {
    throw createError(compileResult);
  }
  for (const w of compileResult.diagnostics) {
    if (w.severity === "warning") {
      console.warn(`Warning [${w.code}]: ${w.message}\n  source: ${formatSources(w)}`);
    }
  }
  return { compileResult, moduleGraph: written.moduleGraph };
}

function formatErrorLines(diagnostics: readonly CompilerDiagnostic[]): string[] {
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
