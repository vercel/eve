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
import type { EveRuntime, RuntimeOptions } from "./types.js";

export function createRuntime(options: RuntimeOptions): EveRuntime {
  ensureEveCoreHostRegistered();
  let backend!: RuntimeBackend;
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: options.callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  const channels =
    options.channels !== undefined
      ? createRuntimeChannelRegistry(options.channels, options.maxOriginHops)
      : undefined;
  const channelHost = channels !== undefined ? createActorChannelHost(channels) : undefined;
  const base = createRuntimeWithInit(options, {
    ...(channelHost !== undefined && { channelHost }),
    ...(channels !== undefined && { channels }),
    hostPorts: {
      ...coreHost(),
      stepLifecycle: lifecycle.port,
    },
    toCoreAgent: (agent, name) => toServerCoreAgentInput(agent, name, lifecycle),
  });
  const innerBackend = getRuntimeBackend(base);
  backend = {
    ...innerBackend,
    handleAuthorizationCallback: (request, params, ctx) =>
      handleRuntimeOAuthCallback(request, params, innerBackend, ctx),
    setCallbackBaseUrl: (baseUrl, sessionId) => lifecycle.setCallbackBaseUrl(baseUrl, sessionId),
  };
  const runtime: EveRuntime = {
    async close() {
      try {
        await base.close();
      } finally {
        await lifecycle.close();
      }
    },
    run: (input, runOptions) => base.run(input, runOptions),
    session: (sessionId) => base.session(sessionId),
    wakeDueSessions: () => base.wakeDueSessions(),
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}
