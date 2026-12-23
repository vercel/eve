import { createHash } from "node:crypto";

import type { ProductionNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

export function createProductionNitroArtifactsConfig(
  appRoot: string,
  options: { readonly continuationScope?: string } = {},
): ProductionNitroArtifactsConfig {
  return {
    ...(options.continuationScope !== undefined && {
      continuationScope: options.continuationScope,
    }),
    kind: "production",
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
