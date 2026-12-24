import { createHash } from "node:crypto";

import type { ProductionNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

export function createProductionNitroArtifactsConfig(
  appRoot: string,
  options: { readonly agentId?: string } = {},
): ProductionNitroArtifactsConfig {
  return {
    ...(options.agentId !== undefined && { agentId: options.agentId }),
    kind: "production",
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
