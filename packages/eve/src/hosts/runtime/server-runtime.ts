import { mergeCoreHost, type WorkflowRunsPort } from "#context/core-host.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { buildRuntimeIdentity } from "#execution/node-step.js";
import { createEveCoreHost } from "#runtime/register-eve-host.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import { createActorChannelHost, createRuntimeChannelRegistry } from "./channel-dispatch.js";
import {
  createRuntimeStepLifecycle,
  toCompiledCoreAgentInput,
  toServerCoreAgentInput,
} from "#hosts/runtime/inline-agent-layers-loader.js";
import {
  getRuntimeBackend,
  registerRuntimeBackend,
  unwrapAgent,
  type RuntimeBackend,
} from "./internal.js";
import { handleRuntimeOAuthCallback } from "./oauth-callback.js";
import type { AgentOptions, AgentResolver, EveRuntime, RuntimeAgentInput } from "./types.js";

export interface InternalServerAgentOptions {
  readonly channelRegistry?: import("./channel-dispatch.js").RuntimeChannelRegistry;
  readonly continuations?: readonly ContinuationDriver[];
  readonly now?: () => number;
  readonly workflowRuns?: WorkflowRunsPort;
}

export function createServerAgent(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions = {},
  internal: InternalServerAgentOptions = {},
): EveRuntime {
  let backend!: RuntimeBackend;
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: options.callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  const channels =
    internal.channelRegistry ??
    (options.channels !== undefined ? createRuntimeChannelRegistry(options.channels) : undefined);
  let aliasListener: ((sessionId: string, tokens: readonly string[]) => void) | undefined;
  const channelHost =
    channels !== undefined
      ? createActorChannelHost(channels, (sid, tokens) => aliasListener?.(sid, tokens))
      : undefined;
  const base = createRuntimeWithInit(input, options, {
    ...(channelHost !== undefined && { channelHost }),
    ...(channels !== undefined && { channels }),
    ...(internal.continuations !== undefined && { continuations: internal.continuations }),
    ...(internal.now !== undefined && { now: internal.now }),
    hostPorts: mergeCoreHost(createEveCoreHost(), {
      host: {
        stepLifecycle: lifecycle.port,
        ...(internal.workflowRuns !== undefined && { workflowRuns: internal.workflowRuns }),
      },
    }),
    runtimeIdentity: buildRuntimeIdentity,
    toCoreAgent: (agent, name) => {
      const resolved = unwrapAgent(agent);
      if (!("model" in resolved)) {
        return toCompiledCoreAgentInput(resolved.graph, lifecycle, {
          ...(resolved.createChannelRuntime !== undefined && {
            createChannelRuntime: resolved.createChannelRuntime,
          }),
          ...(resolved.nodeId !== undefined && { nodeId: resolved.nodeId }),
          resolveModel: resolved.resolveModel,
          ...(resolved.sessionAgent !== undefined && { sessionAgent: resolved.sessionAgent }),
          ...(resolved.workflowRuns === true && { workflowRuns: true }),
        });
      }
      return toServerCoreAgentInput(resolved, name, lifecycle);
    },
  });
  const innerBackend = getRuntimeBackend(base);
  backend = {
    ...innerBackend,
    handleAuthorizationCallback: (request, params, ctx) =>
      handleRuntimeOAuthCallback(request, params, innerBackend, ctx),
    async prewarm(sessionId) {
      const result = await innerBackend.prewarm(sessionId);
      await lifecycle.prewarmSession(sessionId);
      return result;
    },
    setCallbackBaseUrl: (baseUrl, sessionId) => lifecycle.setCallbackBaseUrl(baseUrl, sessionId),
    setContinuationAliasListener: (listener) => {
      aliasListener = listener;
    },
  };
  const runtime: EveRuntime = {
    ...base,
    async close() {
      try {
        await base.close();
      } finally {
        await lifecycle.close();
      }
    },
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}

/**
 * Creates an embedded eve agent backed by the chosen persistence strategy (`memory()`,
 * `indexedDb()`, `kv()`, or `vercel()`).
 *
 * Automatically threads eve's server core host (OTel tracing, semantic error rules,
 * `web_search` provider resolution, and approval responder auth).
 */
export function createAgent(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions = {},
): EveRuntime {
  return createServerAgent(input, options);
}
