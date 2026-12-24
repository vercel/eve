import type { Runtime } from "#channel/types.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  readBundledCompiledArtifacts,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export interface DevelopmentNitroArtifactsConfig {
  readonly agentId?: string;
  readonly appRoot: string;
  readonly inProcess?: {
    readonly getAgent: () => SessionAgent;
    readonly runtime: Runtime;
  };
  readonly kind: "development";
}

export interface ProductionNitroArtifactsConfig {
  readonly agentId?: string;
  readonly kind: "production";
  readonly sandboxScope: string;
}

export type NitroArtifactsConfig = DevelopmentNitroArtifactsConfig | ProductionNitroArtifactsConfig;

export function resolveNitroCompiledArtifactsSource(
  config: NitroArtifactsConfig,
): RuntimeCompiledArtifactsSource {
  if (config.kind === "development") {
    if (config.inProcess !== undefined) {
      const source = config.inProcess.getAgent().source;
      if (source !== undefined) return source;
    }
    return createDiskRuntimeCompiledArtifactsSource(config.appRoot, {
      ...(config.agentId !== undefined && { agentId: config.agentId }),
      sandboxAppRoot: config.appRoot,
    });
  }

  if (readBundledCompiledArtifacts() !== null) {
    return createBundledRuntimeCompiledArtifactsSource(config.sandboxScope, {
      ...(config.agentId !== undefined && { agentId: config.agentId }),
    });
  }

  throw new Error("eve Nitro production requires bundled artifacts.");
}
