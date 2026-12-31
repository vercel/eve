import { createHash } from "node:crypto";

import type { ProductionNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

export function createProductionNitroArtifactsConfig(
  appRoot: string,
  options: {
    readonly agentId?: string;
    readonly legacyAgentNames?: readonly string[];
  } = {},
): ProductionNitroArtifactsConfig {
  return {
    ...(options.agentId !== undefined && { agentId: options.agentId }),
    kind: "production",
    ...(options.agentId !== undefined &&
      options.legacyAgentNames !== undefined &&
      options.legacyAgentNames.length > 0 && { legacyAgentNames: options.legacyAgentNames }),
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
