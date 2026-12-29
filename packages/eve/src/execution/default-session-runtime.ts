import type { Runtime } from "#channel/types.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  readBundledCompiledArtifacts,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { eveGlobal } from "#shared/eve-global.js";

const MAX_HOSTED_WORLD_ACTOR_RUNTIMES = 64;

type CachedHostedRuntime = Runtime & { readonly close?: () => Promise<void> };

const hostedWorldActorRuntimes = () =>
  eveGlobal("eve.hosted-world-actor-runtimes", () => new Map<string, CachedHostedRuntime>());

export function compiledArtifactsRuntimeCacheKey(
  source: RuntimeCompiledArtifactsSource | undefined,
  nodeId?: string,
): string {
  const nodeSuffix = nodeId !== undefined ? `:${nodeId}` : "";
  if (source === undefined) return `env${nodeSuffix}`;
  const scope = source.agentId ?? "";
  if (source.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    return `bundled:${scope}:${bundled?.hostMetadata?.agentName ?? ""}:${bundled?.hostMetadata?.appRoot ?? ""}${nodeSuffix}`;
  }
  if (source.kind === "disk") return `disk:${scope}:${source.appRoot}${nodeSuffix}`;
  return `memory:${scope}:${source.id}${nodeSuffix}`;
}

export function cachedHostedWorldActorRuntime<T extends Runtime>(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource | undefined,
  create: () => T,
  nodeId?: string,
): T {
  const cache = hostedWorldActorRuntimes();
  const key = compiledArtifactsRuntimeCacheKey(compiledArtifactsSource, nodeId);
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing as T;
  }
  const created = create();
  if (cache.size >= MAX_HOSTED_WORLD_ACTOR_RUNTIMES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      void evicted?.close?.().catch(() => undefined);
    }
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
  const createDualHostedRuntime = await workflowRuns.loadCreateDualHostedRuntime();
  return cachedHostedWorldActorRuntime(
    compiledArtifactsSource,
    () =>
      createDualHostedRuntime(
        compiledArtifactsSource === undefined
          ? {}
          : {
              compiledArtifactsSource,
              ...(options?.nodeId !== undefined && { nodeId: options.nodeId }),
            },
      ),
    options?.nodeId,
  );
}
