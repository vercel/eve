import type { Runtime } from "#channel/types.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";
import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import { readBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { readCompiledArtifactsOverride } from "#runtime/compiled-artifacts-override.js";
import { bindRequestToAgent, servedAgentId } from "#execution/request-agent.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import {
  type NitroArtifactsConfig,
  resolveNitroCompiledArtifactsSource,
} from "#internal/nitro/routes/runtime-artifacts.js";

interface NitroChannelRuntimeBundle {
  readonly agentName: string;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly resolveRemoteAgentStreamHeaders?: RemoteAgentStreamHeadersResolver;
  readonly runtime: Runtime;
}

export async function resolveNitroChannelRuntimeBundle(
  config: NitroArtifactsConfig,
  request?: Request,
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
      compiledArtifactsSource: resolveNitroCompiledArtifactsSource(config),
      resolveRemoteAgentStreamHeaders: async (input) => {
        const { resolveRemoteAgentStreamHeaders } =
          await import("#execution/agent-sessions/remote.js");
        return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
      },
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
  if (overrideSource === undefined && compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.loadRootChannels !== undefined && bundled.hostMetadata !== undefined) {
      const channels = await bundled.loadRootChannels();
      const runtime = createWorkflowRuntime({ compiledArtifactsSource });
      if (request !== undefined) bindRequestToAgent(request, servedAgent);
      return {
        agentName: bundled.hostMetadata.agentName,
        channels,
        compiledArtifactsSource,
        resolveRemoteAgentStreamHeaders: async (input) => {
          const [bundle, { resolveRemoteAgentStreamHeaders }] = await Promise.all([
            getCompiledRuntimeAgentBundle({ compiledArtifactsSource }),
            import("#execution/agent-sessions/remote.js"),
          ]);
          return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
        },
        runtime,
      };
    }
  }
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource,
  });
  const runtime = createWorkflowRuntime({ compiledArtifactsSource });
  if (request !== undefined) bindRequestToAgent(request, servedAgent);
  return {
    agentName: bundle.resolvedAgent.config?.name ?? "eve",
    compiledArtifactsSource: bundle.compiledArtifactsSource,
    channels: bundle.graph.root.channels,
    resolveRemoteAgentStreamHeaders: async (input) => {
      const { resolveRemoteAgentStreamHeaders } =
        await import("#execution/agent-sessions/remote.js");
      return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
    },
    runtime,
  };
}
