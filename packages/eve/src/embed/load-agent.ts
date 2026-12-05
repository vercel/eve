import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { createPrewarmedAgentGraph } from "#agent-graph/build.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import type { Runtime } from "#channel/types.js";
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import { createActorRuntime } from "#execution/actors/actor-runtime.js";
import type { Sessions } from "#platform/entities.js";
import {
  computeExtensionModuleMapFingerprint,
  loadCompiledModuleMapFromAuthoredSource,
} from "#internal/authored-module-map-loader.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export interface LoadAgentPlatform {
  readonly sessions?: Sessions;
}

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly platform?: LoadAgentPlatform;
  readonly previous?: SessionAgent;
  readonly cacheBust?: string;
}

const loadedModuleState = new WeakMap<
  SessionAgent,
  { readonly fingerprint: string; readonly moduleMap: CompiledModuleMap }
>();

const EMPTY_MODEL_METADATA: ModelMetadata = {
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
};

const agentPlatformRuntimes = new WeakMap<SessionAgent, Runtime>();

export function agentPlatformRuntime(agent: SessionAgent): Runtime | undefined {
  return agentPlatformRuntimes.get(agent);
}

export function attachAgentPlatform(
  agent: SessionAgent,
  platform: LoadAgentPlatform | undefined,
): void {
  if (platform?.sessions === undefined) return;
  const { sessions } = platform;
  agentPlatformRuntimes.set(
    agent,
    createActorRuntime(
      { agent },
      {
        actors: sessions.actors,
        chunks: sessions.chunks,
        deploymentId: "embedded",
        ...(sessions.keepAlive !== undefined && { keepAlive: sessions.keepAlive }),
        ...(sessions.wake !== undefined && { wake: sessions.wake }),
      },
    ),
  );
}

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

  const {
    compileResult,
    compiledArtifactsSource,
    fingerprint,
    modelMetadata,
    moduleGraph,
    moduleMap,
  } = await runWithInProcessCompile(async () => {
    const { compileAgentInWorkspace } = await import("#compiler/compile-agent.js");
    const compiled = await compileAgentInWorkspace({
      artifactLocations: { publishedRoot: artifactRoot, writeRoot: artifactRoot },
      developmentExtensions: options.developmentExtensions,
      startPath: agentRoot,
      writeToDisk: false,
    });
    const { manifest, metadata } = compiled.compileResult;
    const resolvedModelMetadata = compiled.compileResult.modelMetadata ?? EMPTY_MODEL_METADATA;
    const nextFingerprint = computeExtensionModuleMapFingerprint(manifest, appRoot);
    const prev =
      options.previous === undefined ? undefined : loadedModuleState.get(options.previous);
    const loadedModuleMap =
      prev !== undefined && prev.fingerprint === nextFingerprint
        ? prev.moduleMap
        : await loadCompiledModuleMapFromAuthoredSource({
            authoredAppRoot: appRoot,
            manifest,
            moduleGraph: compiled.moduleGraph,
            runtimeAppRoot: snapshotRoot,
          });
    return {
      compileResult: compiled.compileResult,
      compiledArtifactsSource: createMemoryRuntimeCompiledArtifactsSource({
        appRoot: snapshotRoot,
        id: generationKey,
        manifest,
        metadata,
        modelMetadata: resolvedModelMetadata,
        moduleMap: loadedModuleMap,
        sandboxAppRoot: appRoot,
      }),
      fingerprint: nextFingerprint,
      modelMetadata: resolvedModelMetadata,
      moduleGraph: compiled.moduleGraph,
      moduleMap: loadedModuleMap,
    };
  });

  const resolvedGraph = await resolveRuntimeAgentGraph({
    manifest: compileResult.manifest,
    moduleMap,
  });
  const agent = fromAgentGraph(
    createPrewarmedAgentGraph({
      appRoot,
      channelRoutes: compileResult.manifest.channelRoutes,
      compiledArtifactsSource,
      id: `load-agent:${generationKey}`,
      modelMetadata,
      moduleGraph,
      moduleMap,
      resolvedGraph,
    }),
    { runtimeReferenceId: `in-process:${modeKey}` },
  );
  loadedModuleState.set(agent, { fingerprint, moduleMap });
  attachAgentPlatform(agent, options.platform);
  return agent;
}
