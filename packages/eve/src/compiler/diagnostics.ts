import type { DiscoverDiagnostic, DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";
import type { AgentSourceDescriptor } from "#compiler/source-graph.js";

type CompilerDiagnosticSeverity = "error" | "warning";

interface CompilerDiagnosticSource {
  logicalPath?: string;
  nodeId: string;
  sourceId?: string;
  sourcePath?: string;
}

export interface CompilerDiagnostic {
  code: string;
  message: string;
  severity: CompilerDiagnosticSeverity;
  sources: readonly CompilerDiagnosticSource[];
}

export function projectDiscoverDiagnostic(
  diagnostic: DiscoverDiagnostic,
  nodeId: string,
): CompilerDiagnostic {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    severity: diagnostic.severity,
    sources: [{ nodeId, sourcePath: diagnostic.sourcePath }],
  };
}

export function createChannelRouteShadowedDiagnostic(input: {
  readonly loser: AgentSourceDescriptor;
  readonly method: string;
  readonly nodeId: string;
  readonly urlPath: string;
  readonly winner: AgentSourceDescriptor;
}): CompilerDiagnostic {
  return {
    code: "compile/channel-route-shadowed",
    message:
      `${input.method} ${input.urlPath} from "${input.loser.logicalPath}" is shadowed by ` +
      `"${input.winner.logicalPath}".`,
    severity: "warning",
    sources: [
      toDiagnosticSource(input.nodeId, input.loser),
      toDiagnosticSource(input.nodeId, input.winner),
    ],
  };
}

export function summarizeCompilerDiagnostics(
  diagnostics: readonly CompilerDiagnostic[],
): DiscoverDiagnosticsSummary {
  let errors = 0;
  let warnings = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}

function toDiagnosticSource(
  nodeId: string,
  source: AgentSourceDescriptor,
): CompilerDiagnosticSource {
  const result: CompilerDiagnosticSource = {
    logicalPath: source.logicalPath,
    nodeId,
    sourceId: source.sourceId,
  };
  if (source.backing.kind === "filesystem" || source.backing.kind === "resource") {
    result.sourcePath = source.backing.sourcePath;
  }
  return result;
}
