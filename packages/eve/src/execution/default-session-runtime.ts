import type { Runtime } from "#channel/types.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  readBundledCompiledArtifacts,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { resolveAgentRuntimeMode, type AgentRuntimeMode } from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";

const MAX_HOSTED_WORLD_ACTOR_RUNTIMES = 64;

const hostedWorldActorRuntimes = () =>
  eveGlobal("eve.hosted-world-actor-runtimes", () => new Map<string, Runtime>());

export function compiledArtifactsRuntimeCacheKey(
  source: RuntimeCompiledArtifactsSource | undefined,
): string {
  if (source === undefined) return "env";
  const scope = source.agentId ?? "";
  if (source.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    return `bundled:${scope}:${bundled?.hostMetadata?.agentName ?? ""}:${bundled?.hostMetadata?.appRoot ?? ""}`;
  }
  if (source.kind === "disk") return `disk:${scope}:${source.appRoot}`;
  return `memory:${scope}:${source.id}`;
}

export function resolveCompiledRuntimeMode(
  compiledArtifactsSource?: RuntimeCompiledArtifactsSource,
  loadedAgent?: SessionAgent,
): AgentRuntimeMode {
  if (loadedAgent?.config !== undefined) {
    return resolveAgentRuntimeMode(loadedAgent.config.experimental);
  }
  if (compiledArtifactsSource === undefined || compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    return resolveAgentRuntimeMode(
      bundled?.hostMetadata?.runtime !== undefined
        ? { runtime: bundled.hostMetadata.runtime }
        : undefined,
    );
  }
  if (compiledArtifactsSource.kind === "memory") {
    return resolveAgentRuntimeMode(
      compiledArtifactsSource.agentConfig.experimental ??
        (compiledArtifactsSource.hostMetadata?.runtime !== undefined
          ? { runtime: compiledArtifactsSource.hostMetadata.runtime }
          : undefined),
    );
  }
  return resolveAgentRuntimeMode();
}

export function cachedHostedWorldActorRuntime<T extends Runtime>(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource | undefined,
  create: () => T,
): T {
  const cache = hostedWorldActorRuntimes();
  const key = compiledArtifactsRuntimeCacheKey(compiledArtifactsSource);
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing as T;
  }
  const created = create();
  if (cache.size >= MAX_HOSTED_WORLD_ACTOR_RUNTIMES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, created);
  return created;
}

export interface ResolveHostedRuntimeOptions {
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly loadedAgent?: SessionAgent;
  readonly nodeId?: string;
}

export async function activeServerSessionRuntime(
  options?: ResolveHostedRuntimeOptions,
): Promise<Runtime> {
  if (installedInProcessRuntime() !== undefined) {
    return activeSessionRuntime();
  }
  const bundled = readBundledCompiledArtifacts();
  const compiledArtifactsSource =
    options?.compiledArtifactsSource ??
    (bundled !== null ? createBundledRuntimeCompiledArtifactsSource() : undefined);
  const mode = resolveCompiledRuntimeMode(compiledArtifactsSource, options?.loadedAgent);
  if (mode === "world-actor") {
    const createDualHostedRuntime = await workflowRuns.loadCreateDualHostedRuntime();
    return cachedHostedWorldActorRuntime(compiledArtifactsSource, () =>
      createDualHostedRuntime(
        compiledArtifactsSource === undefined
          ? {}
          : {
              compiledArtifactsSource,
              ...(options?.nodeId !== undefined && { nodeId: options.nodeId }),
            },
      ),
    );
  }
  const createRuntime = await workflowRuns.loadCreateRuntime();
  return options?.compiledArtifactsSource !== undefined
    ? activeSessionRuntime({
        compiledArtifactsSource: options.compiledArtifactsSource,
        createRuntime,
        ...(options.nodeId !== undefined && { nodeId: options.nodeId }),
      })
    : activeSessionRuntime();
}
