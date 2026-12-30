import type { Runtime } from "#channel/types.js";
import { collectLegacyAgentNames } from "#execution/request-agent.js";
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
  readonly legacyAgentNames?: readonly string[];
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

  const bundled = readBundledCompiledArtifacts();
  if (bundled !== null) {
    const legacyAgentNames =
      config.agentId === undefined
        ? undefined
        : (config.legacyAgentNames ??
          collectLegacyAgentNames(
            bundled.agentConfig?.id,
            bundled.agentConfig?.name,
            bundled.hostMetadata?.agentName,
          ));
    return createBundledRuntimeCompiledArtifactsSource(config.sandboxScope, {
      ...(config.agentId !== undefined && {
        agentId: config.agentId,
        ...(legacyAgentNames !== undefined && legacyAgentNames.length > 0 && { legacyAgentNames }),
      }),
    });
  }

  throw new Error("eve Nitro production requires bundled artifacts.");
}
