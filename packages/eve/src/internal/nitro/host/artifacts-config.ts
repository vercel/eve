import { createHash } from "node:crypto";

import type { ProductionNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

export function createProductionNitroArtifactsConfig(
  appRoot: string,
): ProductionNitroArtifactsConfig {
  return {
    kind: "production",
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
