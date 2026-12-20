import type { Runtime } from "#channel/types.js";
import { createWorkflowRuntime, installWorkflowHost } from "#hosts/workflow/runtime.js";

export { installWorkflowHost };
import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import { readBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
import {
  getCompiledRuntimeAgentBundle,
  type CompiledRuntimeAgentBundle,
} from "#execution/session/compiled-agent-cache.js";
import { readCompiledArtifactsOverride } from "#compiler/resolve/compiled-artifacts-override.js";
import { bindRequestToAgent, servedAgentId } from "#execution/request-agent.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import {
  type NitroArtifactsConfig,
  resolveNitroCompiledArtifactsSource,
} from "#internal/nitro/routes/runtime-artifacts.js";

interface NitroChannelRuntimeBundle {
  readonly agentName: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly resolveRemoteAgentStreamHeaders?: RemoteAgentStreamHeadersResolver;
  readonly runtime: Runtime;
}

function lazyRemoteAgentStreamHeaders(
  loadBundle: () => Promise<CompiledRuntimeAgentBundle> | CompiledRuntimeAgentBundle,
): RemoteAgentStreamHeadersResolver {
  return async (input) => {
    const [bundle, { resolveRemoteAgentStreamHeaders }] = await Promise.all([
      loadBundle(),
      import("#execution/agent-sessions/remote.js"),
    ]);
    return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
  };
}

export async function resolveNitroChannelRuntimeBundle(
  config: NitroArtifactsConfig,
  request?: Request,
): Promise<NitroChannelRuntimeBundle> {
  if (config.kind === "development" && config.inProcess !== undefined) {
    const agent = config.inProcess.getAgent();
    const bundle = agent.compiled;
    if (bundle === undefined) {
      const { resolveInProcessHttpChannels } = await import("#compiler/default-channels.js");
      return {
        agentName: agent.name ?? agent.id,
        channels: await resolveInProcessHttpChannels(agent),
        runtime: config.inProcess.runtime,
      };
    }
    return {
      agentName: agent.name ?? agent.id,
      channels: bundle.graph.root.channels,
      compiledArtifactsSource: resolveNitroCompiledArtifactsSource(config),
      resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() => bundle),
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
  const runtime = createWorkflowRuntime({ compiledArtifactsSource });
  if (overrideSource === undefined && compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.loadRootChannels !== undefined && bundled.hostMetadata !== undefined) {
      const channels = await bundled.loadRootChannels();
      if (request !== undefined) bindRequestToAgent(request, servedAgent);
      return {
        agentName: bundled.hostMetadata.agentName,
        channels,
        compiledArtifactsSource,
        resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() =>
          getCompiledRuntimeAgentBundle({ compiledArtifactsSource }),
        ),
        runtime,
      };
    }
  }
  const bundle = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
  if (request !== undefined) bindRequestToAgent(request, servedAgent);
  return {
    agentName: bundle.resolvedAgent.config?.name ?? "eve",
    compiledArtifactsSource: bundle.compiledArtifactsSource,
    channels: bundle.graph.root.channels,
    resolveRemoteAgentStreamHeaders: lazyRemoteAgentStreamHeaders(() => bundle),
    runtime,
  };
}
