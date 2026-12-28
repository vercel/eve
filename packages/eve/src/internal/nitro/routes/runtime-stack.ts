import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import type { Runtime } from "#channel/types.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import {
  cachedHostedWorldActorRuntime,
  resolveCompiledRuntimeMode,
} from "#execution/default-session-runtime.js";
import { bindRequestToAgent, servedAgentId } from "#execution/request-agent.js";
import {
  readBundledCompiledArtifacts,
  readCompiledArtifactsOverride,
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { createWorkflowRuntime, installWorkflowHost } from "#hosts/workflow/runtime.js";
import { createDualHostedRuntime, type DualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import {
  type NitroArtifactsConfig,
  resolveNitroCompiledArtifactsSource,
} from "#internal/nitro/routes/runtime-artifacts.js";

export { installWorkflowHost };

export function resolveHostedWorldActorRuntimeForSource(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): DualHostedRuntime {
  installWorkflowHost();
  return cachedHostedWorldActorRuntime(compiledArtifactsSource, () =>
    createDualHostedRuntime({ compiledArtifactsSource }),
  );
}

export function resolveHostedNitroRuntime(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
  loadedAgent?: SessionAgent,
): Runtime {
  if (resolveCompiledRuntimeMode(compiledArtifactsSource, loadedAgent) === "world-actor") {
    return resolveHostedWorldActorRuntimeForSource(compiledArtifactsSource);
  }
  return createWorkflowRuntime({ compiledArtifactsSource });
}

interface NitroChannelRuntimeBundle {
  readonly agentName: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly resolveRemoteAgentStreamHeaders?: RemoteAgentStreamHeadersResolver;
  readonly runtime: Runtime;
}

function lazyRemoteAgentStreamHeaders(
  loadAgent: () => Promise<SessionAgent> | SessionAgent,
): RemoteAgentStreamHeadersResolver {
  return async (input) => {
    const [agent, { resolveRemoteAgentStreamHeaders }, { collectSubagentRegistries }] =
      await Promise.all([
        loadAgent(),
        import("#execution/agent-sessions/remote.js"),
        import("#hosts/runtime/lower-agent-config.js"),
      ]);
    const fallback = agent.roster({}).remote;
    const subagentRegistries =
      agent.config !== undefined
        ? collectSubagentRegistries(agent.config, agent.name ?? agent.id)
        : fallback !== undefined
          ? [fallback]
          : [];
    return await resolveRemoteAgentStreamHeaders({
      subagentRegistries,
      ...input,
    });
  };
}

export async function resolveNitroChannelRuntimeBundle(
  config: NitroArtifactsConfig,
  request?: Request,
): Promise<NitroChannelRuntimeBundle> {
  if (config.kind === "development" && config.inProcess !== undefined) {
    const agent = config.inProcess.getAgent();
    const { resolveInProcessHttpChannels } = await import("#compiler/default-channels.js");
    return {
      agentName: agent.name ?? agent.id,
      channels: await resolveInProcessHttpChannels(agent),
      compiledArtifactsSource: resolveNitroCompiledArtifactsSource(config),
      resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() => agent),
      runtime: config.inProcess.runtime,
    };
  }
  const overrideSource =
    request === undefined ? undefined : await readCompiledArtifactsOverride()?.resolve(request);
  const servedAgent = overrideSource === undefined ? undefined : servedAgentId(overrideSource);
  const compiledArtifactsSource =
    overrideSource === undefined
      ? resolveNitroCompiledArtifactsSource(config)
      : {
          ...overrideSource,
          agentId: servedAgent,
          ...(overrideSource.kind === "disk" &&
            overrideSource.scheduleCollectionsSource === undefined && {
              scheduleCollectionsSource: resolveNitroCompiledArtifactsSource(config),
            }),
        };
  const agentScope = servedAgent ?? compiledArtifactsSource.agentId;
  if (overrideSource === undefined && compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.loadRootChannels !== undefined && bundled.hostMetadata !== undefined) {
      const channels = await bundled.loadRootChannels();
      const runtime = resolveHostedNitroRuntime(compiledArtifactsSource);
      if (request !== undefined) bindRequestToAgent(request, agentScope);
      return {
        agentName: bundled.hostMetadata.agentName,
        channels,
        compiledArtifactsSource,
        resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() =>
          resolveSessionAgentFromSource({ compiledArtifactsSource }),
        ),
        runtime,
      };
    }
  }
  const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
  const effectiveSource = agent.source ?? compiledArtifactsSource;
  const runtime = resolveHostedNitroRuntime(effectiveSource, agent);
  if (request !== undefined) bindRequestToAgent(request, agentScope);
  return {
    agentName: agent.name ?? agent.id ?? "eve",
    compiledArtifactsSource: effectiveSource,
    channels: agent.channels?.() ?? [],
    resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() => agent),
    runtime,
  };
}
