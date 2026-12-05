import type { Runtime } from "#channel/types.js";
import { createActorRuntime, type ActorSessionHost } from "#execution/actors/actor-runtime.js";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import type { Sessions } from "#platform/entities.js";
import { processPlatform } from "#platform/process.js";
import { resolveRemoteAgentStreamHeaders } from "#execution/agent-sessions/remote.js";
import type { RemoteAgentStreamHeadersResolver } from "#internal/nitro/routes/channel-route-context.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import {
  type NitroArtifactsConfig,
  resolveNitroCompiledArtifactsSource,
} from "#internal/nitro/routes/runtime-artifacts.js";

interface NitroChannelRuntimeBundle {
  readonly agentName: string;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly resolveRemoteAgentStreamHeaders?: RemoteAgentStreamHeadersResolver;
  readonly runtime: Runtime;
}

export async function resolveNitroChannelRuntimeBundle(
  config: NitroArtifactsConfig,
): Promise<NitroChannelRuntimeBundle> {
  if (config.kind === "development" && config.inProcess !== undefined) {
    const agent = config.inProcess.getAgent();
    const bundle = agent.compiled;
    if (bundle === undefined) {
      throw new Error("In-process development agent is missing a compiled runtime bundle.");
    }
    return {
      agentName: agent.name ?? agent.id,
      channels: bundle.graph.root.channels,
      resolveRemoteAgentStreamHeaders: async (input) =>
        await resolveRemoteAgentStreamHeaders({ bundle, ...input }),
      runtime: config.inProcess.runtime,
    };
  }
  const compiledArtifactsSource = resolveNitroCompiledArtifactsSource(config);
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource,
  });
  const platform = await processPlatform();
  const runtime =
    platform.sessions === undefined
      ? createWorkflowRuntime({ compiledArtifactsSource })
      : createActorRuntime(
          { compiledArtifactsSource },
          actorHostFor(platform.sessions, platform.deployment.deploymentId() ?? "eve"),
        );
  return {
    agentName: bundle.resolvedAgent.config?.name ?? "eve",
    channels: bundle.graph.root.channels,
    resolveRemoteAgentStreamHeaders: async (input) =>
      await resolveRemoteAgentStreamHeaders({ bundle, ...input }),
    runtime,
  };
}

const actorHosts = new WeakMap<Sessions, ActorSessionHost>();

function actorHostFor(sessions: Sessions, deploymentId: string): ActorSessionHost {
  let host = actorHosts.get(sessions);
  if (host === undefined) {
    host = {
      actors: sessions.actors,
      chunks: sessions.chunks,
      deploymentId,
      ...(sessions.wake !== undefined && { wake: sessions.wake.bind(sessions) }),
      ...(sessions.keepAlive !== undefined && { keepAlive: sessions.keepAlive.bind(sessions) }),
    };
    actorHosts.set(sessions, host);
  }
  return host;
}
