import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";

export const SANDBOX_PREPARED_ARTIFACTS_KIND = "eve-sandbox-prepared-artifacts";
export const SANDBOX_PREPARED_ARTIFACTS_VERSION = 2;

export interface SandboxPreparedArtifactEntry {
  readonly artifact: SandboxPreparedArtifact;
  readonly nodeId: string;
  readonly providerName: string;
}

export interface SandboxPreparedArtifactsManifest {
  readonly entries: readonly SandboxPreparedArtifactEntry[];
  readonly kind: typeof SANDBOX_PREPARED_ARTIFACTS_KIND;
  readonly version: typeof SANDBOX_PREPARED_ARTIFACTS_VERSION;
}

export function createSandboxPreparedArtifactsManifest(
  entries: readonly SandboxPreparedArtifactEntry[],
): SandboxPreparedArtifactsManifest {
  return {
    entries: [...entries].sort((left, right) => left.nodeId.localeCompare(right.nodeId)),
    kind: SANDBOX_PREPARED_ARTIFACTS_KIND,
    version: SANDBOX_PREPARED_ARTIFACTS_VERSION,
  };
}
