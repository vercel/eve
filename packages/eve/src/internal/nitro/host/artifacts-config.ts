import { createHash } from "node:crypto";

import { resolvePackageSourceFilePath } from "#internal/application/package.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { resolveDevelopmentRuntimeArtifactsPointerPath } from "#internal/nitro/dev-runtime-artifacts.js";
import type {
  DevelopmentNitroArtifactsConfig,
  ProductionNitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { usesParentDevelopmentWorkflowWorld } from "#internal/workflow/development-world-protocol.js";
import type { AgentWorkflowWorldDefinition } from "#shared/agent-definition.js";

const MODULE_MAP_LOADER_SOURCE_PATH = "src/internal/authored-module-map-loader.ts";

function developmentDurableReference(
  configuredWorld: AgentWorkflowWorldDefinition | undefined,
): "development-generation" | undefined {
  return usesParentDevelopmentWorkflowWorld(configuredWorld) ? "development-generation" : undefined;
}

export function createDevelopmentGenerationArtifactsSource(input: {
  readonly appRoot: string;
  readonly configuredWorld?: AgentWorkflowWorldDefinition;
  readonly runtimeAppRoot: string;
}) {
  return createDiskRuntimeCompiledArtifactsSource(input.runtimeAppRoot, {
    durableReference: developmentDurableReference(input.configuredWorld),
    moduleMapLoaderPath: resolvePackageSourceFilePath(MODULE_MAP_LOADER_SOURCE_PATH),
    sandboxAppRoot: input.appRoot,
  });
}

export function createDevelopmentNitroArtifactsConfig(input: {
  readonly appRoot: string;
  readonly configuredWorld?: AgentWorkflowWorldDefinition;
}): DevelopmentNitroArtifactsConfig {
  return {
    appRoot: input.appRoot,
    devRuntimeArtifactsPointerPath: resolveDevelopmentRuntimeArtifactsPointerPath(input.appRoot),
    durableArtifactsReference: developmentDurableReference(input.configuredWorld),
    kind: "development",
    moduleMapLoaderPath: resolvePackageSourceFilePath(MODULE_MAP_LOADER_SOURCE_PATH),
  };
}

export function createProductionNitroArtifactsConfig(
  appRoot: string,
): ProductionNitroArtifactsConfig {
  return {
    kind: "production",
    sandboxScope: createHash("sha256").update(appRoot).digest("hex").slice(0, 16),
  };
}
