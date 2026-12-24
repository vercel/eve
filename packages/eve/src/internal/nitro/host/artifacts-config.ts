import { createHash } from "node:crypto";

import type { ProductionRouteData } from "#routes/host-route-runtime.js";

export function createProductionNitroArtifactsConfig(appRoot: string): ProductionRouteData {
  return {
    kind: "production",
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
