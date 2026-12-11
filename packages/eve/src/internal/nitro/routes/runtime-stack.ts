import type { Runtime } from "#channel/types.js";
import type { RemoteAgentStreamHeadersResolver } from "#channel/route-context.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { readBundledCompiledArtifacts } from "#runtime/loaders/bundled-artifacts.js";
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

function createLazyWorkflowRuntime(
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Runtime {
  let runtimePromise: Promise<Runtime> | undefined;
  const load = (): Promise<Runtime> =>
    (runtimePromise ??= import("#hosts/workflow/runtime.js")
      .then(({ createWorkflowRuntime }) => createWorkflowRuntime({ compiledArtifactsSource }))
      .catch((error) => {
        runtimePromise = undefined;
        throw error;
      }));
  return {
    createSession: async (input) => await (await load()).createSession(input),
    dispatchContinuation: async (input) => await (await load()).dispatchContinuation(input),
    dispatchSession: async (input) => await (await load()).dispatchSession(input),
    resolveContinuation: async (continuationToken, options) =>
      await (await load()).resolveContinuation(continuationToken, options),
    getEventStream: async (sessionId, options) =>
      await (await load()).getEventStream(sessionId, options),
    getLineStream: async (sessionId, options) =>
      await (await load()).getLineStream(sessionId, options),
    getStreamTailIndex: async (sessionId) => await (await load()).getStreamTailIndex(sessionId),
    getStreamTailInfo: async (sessionId) => await (await load()).getStreamTailInfo!(sessionId),
    getStreamVersion: async (sessionId) => await (await load()).getStreamVersion!(sessionId),
    readChildBinding: async (sessionId, childSessionId) =>
      await (
        await load()
      ).readChildBinding!(sessionId, childSessionId),
    hasRunnableOwner: async (sessionId) => await (await load()).hasRunnableOwner!(sessionId),
    prewarmSession: async (sessionId) => await (await load()).prewarmSession!(sessionId),
  };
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
      const runtime = createLazyWorkflowRuntime(compiledArtifactsSource);
      return {
        agentName: bundled.hostMetadata.agentName,
        channels,
        resolveRemoteAgentStreamHeaders: async (input) => {
          const [{ getCompiledRuntimeAgentBundle }, { resolveRemoteAgentStreamHeaders }] =
            await Promise.all([
              import("#runtime/sessions/compiled-agent-cache.js"),
              import("#execution/agent-sessions/remote.js"),
            ]);
          const bundle = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
          return await resolveRemoteAgentStreamHeaders({ bundle, ...input });
        },
        runtime,
      };
    }
  }
  const { getCompiledRuntimeAgentBundle } =
    await import("#runtime/sessions/compiled-agent-cache.js");
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource,
  });
  const runtime = createLazyWorkflowRuntime(compiledArtifactsSource);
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
