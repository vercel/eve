import type { Runtime } from "#channel/types.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";
import { resolveRemoteAgentStreamHeaders } from "#execution/agent-sessions/remote.js";
import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { readCompiledArtifactsOverride } from "#runtime/compiled-artifacts-override.js";
import {
  bindRequestToAgent,
  scopeRuntimeContinuations,
  servedAgentId,
} from "#execution/request-agent.js";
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
      resolveRemoteAgentStreamHeaders: async (input) =>
        await resolveRemoteAgentStreamHeaders({ bundle, ...input }),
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
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource,
  });
  const workflowRuntime = createWorkflowRuntime({ compiledArtifactsSource });
  const runtime =
    servedAgent === undefined
      ? workflowRuntime
      : scopeRuntimeContinuations(workflowRuntime, servedAgent);
  if (request !== undefined) bindRequestToAgent(request, servedAgent);
  return {
    agentName: bundle.resolvedAgent.config?.name ?? "eve",
    compiledArtifactsSource: bundle.compiledArtifactsSource,
    channels: bundle.graph.root.channels,
    resolveRemoteAgentStreamHeaders: async (input) =>
      await resolveRemoteAgentStreamHeaders({ bundle, ...input }),
    runtime,
  };
}
