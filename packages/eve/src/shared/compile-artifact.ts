import type { DiscoverDiagnosticsSummary } from "#discover/diagnostics.js";

export const COMPILE_METADATA_KIND = "eve-compile-metadata";

export const COMPILE_METADATA_VERSION = 7;

interface CompileArtifactDigest {
  path: string;
  sha256: string;
}

export interface CompileMetadata {
  bundleFormatVersion?: number;
  compile: {
    agentEntry: CompileArtifactDigest;
  };
  discovery: {
    diagnostics: CompileArtifactDigest;
    manifest: CompileArtifactDigest;
    sourceGraphHash: string;
    summary: DiscoverDiagnosticsSummary;
  };
  generator: {
    name: string;
    version: string;
  };
  kind: typeof COMPILE_METADATA_KIND;
  status: "failed" | "ready";
  version: typeof COMPILE_METADATA_VERSION;
}
