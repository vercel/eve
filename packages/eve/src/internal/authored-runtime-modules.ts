import type { AuthoredWorkflowModules } from "#internal/workflow-bundle/builder-support.js";
import type { CompiledAgentManifest } from "#compiler/manifest.js";
import {
  bundleAuthoredModuleForGeneration,
  bundleAuthoredModuleMapForGeneration,
} from "#internal/authored-module-loader.js";
import { collectHostTracedDependencies } from "#internal/host-traced-dependencies.js";
import { resolveInstrumentationLayout } from "#internal/instrumentation-layout.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { matchesSupportedModuleBaseName } from "#discover/filesystem.js";

interface PreparedAuthoredRuntimeInstrumentation {
  readonly kind: "directory";
  readonly moduleCodeBySlot: Readonly<Record<string, string>>;
}

export interface PreparedAuthoredRuntimeModules {
  readonly authoredWorkflowModules: AuthoredWorkflowModules;
  readonly instrumentation: PreparedAuthoredRuntimeInstrumentation;
  readonly platformModuleCode?: string;
  readonly moduleMapCode: string;
  readonly hostBundledPackageRoots: readonly string[];
  readonly sourceModules: readonly string[];
  readonly workflowSourceFingerprint: string | undefined;
}

export async function prepareAuthoredRuntimeModules(input: {
  readonly appRoot: string;
  readonly manifest: CompiledAgentManifest;
  readonly moduleMapPath: string;
  readonly hostBundled?: boolean;
}): Promise<PreparedAuthoredRuntimeModules> {
  const hostBundle =
    input.hostBundled === true
      ? {
          tracedDependencies: collectHostTracedDependencies(input.manifest),
          externalPackageRoots: new Set<string>(),
        }
      : undefined;
  const {
    authoredWorkflowModules,
    code: moduleMapCode,
    sourceModules,
    workflowSourceFingerprint,
  } = await bundleAuthoredModuleMapForGeneration({
    appRoot: input.appRoot,
    manifest: input.manifest,
    moduleMapPath: input.moduleMapPath,
    hostBundle,
  });
  const layout = resolveInstrumentationLayout({ agentRoot: input.manifest.agentRoot });
  const externalDependencies = input.manifest.config.build?.externalDependencies ?? [];
  const bundleInstrumentationModule = async (sourcePath: string): Promise<string> =>
    await bundleAuthoredModuleForGeneration(sourcePath, { externalDependencies, hostBundle });
  const moduleCodeBySlot = Object.fromEntries(
    await mapConcurrent(Object.entries(layout.modulePathsBySlot), async ([slot, sourcePath]) => [
      slot,
      await bundleInstrumentationModule(sourcePath),
    ]),
  );
  const instrumentation = { kind: "directory", moduleCodeBySlot } as const;
  const platformModulePath = findPlatformModule(input.manifest.agentRoot);
  const platformModuleCode =
    platformModulePath === undefined
      ? undefined
      : await bundleInstrumentationModule(platformModulePath);

  return {
    authoredWorkflowModules,
    hostBundledPackageRoots: [...(hostBundle?.externalPackageRoots ?? [])].sort(),
    instrumentation,
    ...(platformModuleCode !== undefined && { platformModuleCode }),
    moduleMapCode,
    sourceModules,
    workflowSourceFingerprint,
  };
}

function findPlatformModule(agentRoot: string): string | undefined {
  const name = readdirSync(agentRoot).find((entry) =>
    matchesSupportedModuleBaseName(entry, "platform"),
  );
  return name === undefined ? undefined : join(agentRoot, name);
}
