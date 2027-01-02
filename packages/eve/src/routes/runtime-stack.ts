import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import type { Runtime } from "#channel/types.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import { bindRequestToAgent, servedAgentId } from "#execution/request-agent.js";
import {
  readBundledCompiledArtifacts,
  readCompiledArtifactsOverride,
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { createWorkflowRuntime, installWorkflowHost } from "#hosts/workflow/runtime.js";
import { type HostRouteRuntime, resolveHostArtifactsSource } from "#routes/host-route-runtime.js";

export { installWorkflowHost };

export interface ResolvedRouteRuntime {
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

export async function resolveRouteRuntime(
  hostRuntime: HostRouteRuntime,
  request?: Request,
): Promise<ResolvedRouteRuntime> {
  if (hostRuntime.development !== undefined) {
    const agent = hostRuntime.development.getAgent();
    const { resolveInProcessHttpChannels } = await import("#compiler/default-channels.js");
    return {
      agentName: agent.name ?? agent.id,
      channels: await resolveInProcessHttpChannels(agent),
      compiledArtifactsSource: resolveHostArtifactsSource(hostRuntime),
      resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() => agent),
      runtime: hostRuntime.development.runtime,
    };
  }
  const overrideSource =
    request === undefined ? undefined : await readCompiledArtifactsOverride()?.resolve(request);
  const servedAgent = overrideSource === undefined ? undefined : servedAgentId(overrideSource);
  const compiledArtifactsSource =
    overrideSource === undefined
      ? resolveHostArtifactsSource(hostRuntime)
      : {
          ...overrideSource,
          agentId: servedAgent,
          legacyAgentNames: undefined,
          ...(overrideSource.kind === "disk" &&
            overrideSource.scheduleCollectionsSource === undefined && {
              scheduleCollectionsSource: resolveHostArtifactsSource(hostRuntime),
            }),
        };
  const isWorldHost =
    hostRuntime.data.kind === "production" && hostRuntime.data.host === "world";
  const runtime = isWorldHost
    ? (
        await (await import("#routes/world-runtime.js")).resolveProductionWorldRuntime(
          compiledArtifactsSource,
        )
      ).runtime
    : createWorkflowRuntime({ compiledArtifactsSource });
  const agentScope = servedAgent ?? compiledArtifactsSource.agentId;
  if (request !== undefined) {
    bindRequestToAgent(request, agentScope, compiledArtifactsSource.legacyAgentNames);
  }
  if (overrideSource === undefined && compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.loadRootChannels !== undefined && bundled.hostMetadata !== undefined) {
      const channels = await bundled.loadRootChannels();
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
  return {
    agentName: agent.name ?? agent.id ?? "eve",
    compiledArtifactsSource: agent.source ?? compiledArtifactsSource,
    channels: agent.channels?.() ?? [],
    resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() => agent),
    runtime,
  };
}
