import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { wrapInProcessCompiledAgent } from "#embed/wrap-compiled-agent.js";
import {
  computeExtensionModuleMapFingerprint,
  loadCompiledModuleMapFromAuthoredSource,
} from "#internal/authored-module-map-loader.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly previous?: SessionAgent;
  readonly cacheBust?: string;
}

const loadedModuleState = new WeakMap<
  SessionAgent,
  { readonly fingerprint: string; readonly moduleMap: CompiledModuleMap }
>();

export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const appRoot = options.appRoot ?? dirname(agentRoot);
  const modeKey = `${agentRoot}:${JSON.stringify(options.developmentExtensions ?? null)}:${process.env.EVE_E2E_MODEL ?? ""}`;
  const generationKey = createHash("sha256")
    .update(`${modeKey}:${options.cacheBust ?? "0"}`)
    .digest("hex")
    .slice(0, 12);
  const snapshotRoot = join(appRoot, ".eve", "in-process", generationKey);
  const artifactRoot = join(snapshotRoot, ".eve");
  const { compiledArtifactsSource, fingerprint, moduleGraph, moduleMap } =
    await runWithInProcessCompile(async () => {
      const { compileAgentInWorkspace } = await import("#compiler/compile-agent.js");
      const compiled = await compileAgentInWorkspace({
        artifactLocations: {
          publishedRoot: artifactRoot,
          writeRoot: artifactRoot,
        },
        developmentExtensions: options.developmentExtensions,
        startPath: agentRoot,
        writeToDisk: false,
      });
      const compiledManifest = compiled.compileResult.manifest;
      const modelMetadata: ModelMetadata = compiled.compileResult.modelMetadata ?? {
        fetchedAt: null,
        kind: "eve-model-metadata",
        models: [],
        providerAliases: {},
        version: 1,
      };
      const provisionalArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
        appRoot: snapshotRoot,
        id: generationKey,
        manifest: compiledManifest,
        metadata: compiled.compileResult.metadata,
        modelMetadata,
        sandboxAppRoot: appRoot,
      });
      const nextFingerprint = computeExtensionModuleMapFingerprint(compiledManifest, appRoot);
      const prevState =
        options.previous === undefined ? undefined : loadedModuleState.get(options.previous);
      const compiledModuleMap =
        prevState !== undefined && prevState.fingerprint === nextFingerprint
          ? prevState.moduleMap
          : await loadCompiledModuleMapFromAuthoredSource({
              authoredAppRoot: appRoot,
              compiledArtifactsSource: provisionalArtifactsSource,
              manifest: compiledManifest,
              moduleGraph: compiled.moduleGraph,
            });
      const artifactsSource = createMemoryRuntimeCompiledArtifactsSource({
        appRoot: snapshotRoot,
        id: generationKey,
        manifest: compiledManifest,
        metadata: compiled.compileResult.metadata,
        modelMetadata,
        moduleMap: compiledModuleMap,
        sandboxAppRoot: appRoot,
      });
      return {
        compiledArtifactsSource: artifactsSource,
        fingerprint: nextFingerprint,
        moduleGraph: compiled.moduleGraph,
        moduleMap: compiledModuleMap,
      };
    });

  const wrappedAgent = await wrapInProcessCompiledAgent({
    appRoot,
    compiledArtifactsSource,
    ...(moduleGraph !== undefined && { moduleGraph }),
    runtimeReferenceId: compiledArtifactsSource.manifest.config.name,
  });

  loadedModuleState.set(wrappedAgent, {
    fingerprint,
    moduleMap,
  });
  return wrappedAgent;
}
