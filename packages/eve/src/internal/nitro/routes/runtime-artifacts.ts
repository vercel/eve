import type { Runtime } from "#channel/types.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  type RuntimeCompiledArtifactsSource,
} from "#compiler/resolve/compiled-artifacts-source.js";
import { readBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export interface DevelopmentNitroArtifactsConfig {
  readonly appRoot: string;
  readonly inProcess?: {
    readonly getAgent: () => SessionAgent;
    readonly runtime: Runtime;
  };
  readonly kind: "development";
}

export interface ProductionNitroArtifactsConfig {
  readonly kind: "production";
  readonly sandboxScope: string;
}

export type NitroArtifactsConfig = DevelopmentNitroArtifactsConfig | ProductionNitroArtifactsConfig;

export function resolveNitroCompiledArtifactsSource(
  config: NitroArtifactsConfig,
): RuntimeCompiledArtifactsSource {
  if (config.kind === "development") {
    if (config.inProcess !== undefined) {
      const compiled = config.inProcess.getAgent().compiled;
      if (compiled?.compiledArtifactsSource === undefined) {
        throw new Error("In-process development agent is missing a compiled runtime bundle.");
      }
      return compiled.compiledArtifactsSource;
    }
    return createDiskRuntimeCompiledArtifactsSource(config.appRoot, {
      sandboxAppRoot: config.appRoot,
    });
  }

  if (readBundledCompiledArtifacts() !== null) {
    return createBundledRuntimeCompiledArtifactsSource(config.sandboxScope);
  }

  throw new Error("eve Nitro production requires bundled artifacts.");
}
