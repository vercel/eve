import { createHash } from "node:crypto";

import type { ProductionRouteData } from "#routes/host-route-runtime.js";
import type { EveHostMode } from "#shared/host-mode.js";

export function createProductionNitroArtifactsConfig(
  appRoot: string,
  options: {
    readonly agentId?: string;
    readonly host?: EveHostMode;
    readonly legacyAgentNames?: readonly string[];
  } = {},
): ProductionRouteData {
  return {
    ...(options.agentId !== undefined && { agentId: options.agentId }),
    ...(options.host !== undefined && options.host !== "workflow" && { host: options.host }),
    kind: "production",
    ...(options.agentId !== undefined &&
      options.legacyAgentNames !== undefined &&
      options.legacyAgentNames.length > 0 && { legacyAgentNames: options.legacyAgentNames }),
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
