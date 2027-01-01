import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { TestHostKind } from "#testing/test-host-kind.js";

import { inProcessConformanceHost, type ConformanceHost } from "./in-process-host.js";

export type { ConformanceHost } from "./in-process-host.js";
export type { TestHostKind } from "#testing/test-host-kind.js";

export async function conformanceHost(
  kind: TestHostKind,
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<ConformanceHost> {
  if (kind === "in-process") return inProcessConformanceHost(compiledArtifactsSource);
  const { workflowConformanceHost } = await import("./workflow-host.js");
  return workflowConformanceHost(compiledArtifactsSource);
}
