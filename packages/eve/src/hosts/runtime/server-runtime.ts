import { coreHost } from "#context/core-host.js";
import { ensureEveCoreHostRegistered } from "#runtime/register-eve-host.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import { createActorChannelHost, createRuntimeChannelRegistry } from "./channel-dispatch.js";
import {
  createRuntimeStepLifecycle,
  toServerCoreAgentInput,
} from "#hosts/runtime/inline-agent-layers-loader.js";
import { getRuntimeBackend, registerRuntimeBackend, type RuntimeBackend } from "./internal.js";
import { handleRuntimeOAuthCallback } from "./oauth-callback.js";
import type { AgentOptions, AgentResolver, EveRuntime, RuntimeAgentInput } from "./types.js";

/**
 * Creates an embedded eve agent backed by the chosen persistence strategy (`memory()`,
 * `indexedDb()`, `kv()`, or `vercel()`).
 *
 * Automatically registers eve's server core host (OTel tracing, semantic error rules,
 * `web_search` provider resolution, and approval responder auth).
 */
export function createAgent(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions = {},
): EveRuntime {
  ensureEveCoreHostRegistered();
  let backend!: RuntimeBackend;
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: options.callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  const channels =
    options.channels !== undefined ? createRuntimeChannelRegistry(options.channels) : undefined;
  const channelHost = channels !== undefined ? createActorChannelHost(channels) : undefined;
  const base = createRuntimeWithInit(input, options, {
    ...(channelHost !== undefined && { channelHost }),
    ...(channels !== undefined && { channels }),
    hostPorts: {
      ...coreHost(),
      stepLifecycle: lifecycle.port,
    },
    toCoreAgent: toServerCoreAgentInput,
  });
  const innerBackend = getRuntimeBackend(base);
  backend = {
    ...innerBackend,
    handleAuthorizationCallback: (request, params, ctx) =>
      handleRuntimeOAuthCallback(request, params, innerBackend, ctx),
    setCallbackBaseUrl: (baseUrl, sessionId) => lifecycle.setCallbackBaseUrl(baseUrl, sessionId),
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
