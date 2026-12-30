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
  readonly legacyAgentNames?: readonly string[];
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
      ...(config.agentId !== undefined && {
        agentId: config.agentId,
        legacyUnscoped: true,
        ...(config.legacyAgentNames !== undefined && {
          legacyAgentNames: config.legacyAgentNames,
        }),
      }),
      sandboxAppRoot: config.appRoot,
    });
  }

  const bundled = readBundledCompiledArtifacts();
  if (bundled !== null) {
    const legacyAgentNames =
      config.agentId === undefined
        ? undefined
        : (config.legacyAgentNames ??
          (bundled.hostMetadata?.agentName !== undefined
            ? [bundled.hostMetadata.agentName]
            : undefined));
    return createBundledRuntimeCompiledArtifactsSource(config.sandboxScope, {
      ...(config.agentId !== undefined && {
        agentId: config.agentId,
        legacyUnscoped: true,
        ...(legacyAgentNames !== undefined && { legacyAgentNames }),
      }),
    });
  }

  throw new Error("eve Nitro production requires bundled artifacts.");
}
