import type { Runtime } from "#channel/types.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";
import { resolveRemoteAgentStreamHeaders } from "#execution/agent-sessions/remote.js";
import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import {
  getCompiledRuntimeAgentBundle,
  type CompiledRuntimeAgentBundle,
} from "#runtime/sessions/compiled-agent-cache.js";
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

const workflowRuntimesByBundle = new WeakMap<CompiledRuntimeAgentBundle, Runtime>();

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
  let runtime = workflowRuntimesByBundle.get(bundle);
  if (runtime === undefined) {
    runtime = createWorkflowRuntime({ compiledArtifactsSource });
    workflowRuntimesByBundle.set(bundle, runtime);
  }
  return {
    agentName: bundle.resolvedAgent.config?.name ?? "eve",
    channels: bundle.graph.root.channels,
    resolveRemoteAgentStreamHeaders: async (input) =>
      await resolveRemoteAgentStreamHeaders({ bundle, ...input }),
    runtime,
  };
}
