import { mergeCoreHost } from "#context/core-host.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import type { InlineScheduleEntry, RuntimeAgentDefinition } from "./blueprint.js";
import { createActorChannelHost, createRuntimeChannelRegistry } from "./channel-dispatch.js";
import { createRuntimeChannelTo } from "./channel-route.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import { toServerCoreAgentInput } from "./inline-agent-plan.js";
import {
  getRuntimeBackend,
  registerRuntimeBackend,
  unwrapAgent,
  type RuntimeBackend,
} from "./internal.js";
import { handleRuntimeOAuthCallback } from "./oauth-callback.js";
import { createRuntimeStepLifecycle } from "./step-lifecycle.js";
import type {
  AgentOptions,
  AgentResolver,
  EveRuntime,
  RuntimeAgentInput,
  RuntimeChannelInput,
} from "./types.js";

function extractStaticConfig(
  input: RuntimeAgentInput | AgentResolver,
): RuntimeAgentDefinition | undefined {
  if (typeof input === "function") return undefined;
  try {
    const unwrapped = unwrapAgent(input);
    return "model" in unwrapped ? unwrapped : unwrapped.config;
  } catch {
    return undefined;
  }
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
  let backend!: RuntimeBackend;
  let runtime!: EveRuntime;
  const staticConfig = extractStaticConfig(input);
  const mergedChannels: Record<string, RuntimeChannelInput> | undefined =
    staticConfig?.channels !== undefined || options.channels !== undefined
      ? { ...staticConfig?.channels, ...options.channels }
      : undefined;
  const schedules: Readonly<Record<string, InlineScheduleEntry>> | undefined =
    staticConfig?.schedules;
  const channels =
    mergedChannels !== undefined && Object.keys(mergedChannels).length > 0
      ? createRuntimeChannelRegistry(mergedChannels)
      : undefined;
  let aliasListener: ((sessionId: string, tokens: readonly string[]) => void) | undefined;
  const channelHost =
    channels !== undefined
      ? createActorChannelHost(channels, (sid, tokens) => aliasListener?.(sid, tokens))
      : undefined;
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: options.callbackBaseUrl,
    createChannelTo: () =>
      channels !== undefined && runtime !== undefined && backend !== undefined
        ? createRuntimeChannelTo(runtime, backend)
        : undefined,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  const base = createRuntimeWithInit(input, options, {
    ...(channelHost !== undefined && { channelHost }),
    ...(channels !== undefined && { channels }),
    hostPorts: mergeCoreHost(createEveCoreHost(), {
      host: { stepLifecycle: lifecycle.port },
    }),
    ...(schedules !== undefined && { schedules }),
    toCoreAgent: (agent, name) => {
      const resolved = unwrapAgent(agent);
      if (!("model" in resolved)) {
        if (resolved.toCoreAgent !== undefined) {
          return resolved.toCoreAgent(lifecycle);
        }
        if (resolved.config === undefined) {
          throw new Error(`Loaded agent "${resolved.id}" is missing its AgentConfig.`);
        }
        return toServerCoreAgentInput(
          resolved.config,
          resolved.name ?? name,
          lifecycle,
          undefined,
          {
            ...(resolved.compiledTaskSubagents === true && { compiledTaskSubagents: true }),
            ...(resolved.createChannelRuntime !== undefined && {
              createChannelRuntime: resolved.createChannelRuntime,
            }),
            ...(resolved.resolveModel !== undefined && { resolveModel: resolved.resolveModel }),
            ...(resolved.sessionAgent !== undefined && { sessionAgent: resolved.sessionAgent }),
          },
        );
>>>>>>> f052c7a6e7 (feat(agent): unify browser and server AgentConfig lowering and decouple runtime consumers from CompiledBundle)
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
  runtime = {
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
