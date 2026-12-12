import type { Runtime } from "#channel/types.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";
import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import { readBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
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
      resolveRemoteAgentStreamHeaders: async (input) => {
        const { resolveRemoteAgentStreamHeaders } =
          await import("#execution/agent-sessions/remote.js");
        return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
      },
      runtime: config.inProcess.runtime,
    };
  }
  const compiledArtifactsSource = resolveNitroCompiledArtifactsSource(config);
  if (compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    if (bundled?.loadRootChannels !== undefined && bundled.hostMetadata !== undefined) {
      const channels = await bundled.loadRootChannels();
      const runtime = createWorkflowRuntime({ compiledArtifactsSource });
      return {
        agentName: bundled.hostMetadata.agentName,
        channels,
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
  return {
    agentName: bundle.resolvedAgent.config?.name ?? "eve",
    channels: bundle.graph.root.channels,
    resolveRemoteAgentStreamHeaders: async (input) => {
      const { resolveRemoteAgentStreamHeaders } =
        await import("#execution/agent-sessions/remote.js");
      return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
    },
    runtime,
  };
}
