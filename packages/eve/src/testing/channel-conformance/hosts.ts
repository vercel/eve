import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";

import {
  inProcessConformanceHost,
  type ConformanceHost,
  type ConformanceHostKind,
} from "./in-process-host.js";

export type { ConformanceHost, ConformanceHostKind } from "./in-process-host.js";

export async function conformanceHost(
  kind: ConformanceHostKind,
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<ConformanceHost> {
  if (kind === "in-process") return inProcessConformanceHost(compiledArtifactsSource);
  const { workflowConformanceHost } = await import("./workflow-host.js");
  return workflowConformanceHost(compiledArtifactsSource);
}
