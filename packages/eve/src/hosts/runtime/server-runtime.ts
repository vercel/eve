import { mergeCoreHost, type WorkflowRunsPort } from "#context/core-host.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { createActorChannelHost, createRuntimeChannelRegistry } from "./channel-dispatch.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import {
  getRuntimeBackend,
  registerRuntimeBackend,
  unwrapAgent,
  type RuntimeBackend,
} from "./internal.js";
import { toServerCoreAgentInput } from "./lower-agent-config.js";
import { handleRuntimeOAuthCallback } from "./oauth-callback.js";
import { createRuntimeStepLifecycle } from "./step-lifecycle.js";
import type { AgentOptions, AgentResolver, EveRuntime, RuntimeAgentInput } from "./types.js";
import { createInProcessWorkflowRunsPort } from "./workflow-host.js";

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
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: options.callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  let workflowRunsHandle:
    | Promise<{ readonly port: WorkflowRunsPort; close(): Promise<void> }>
    | undefined;
  const ensureWorkflowRuns = () => {
    workflowRunsHandle ??= createInProcessWorkflowRunsPort({
      onWake: async (sessionId, wake) => {
        await backend.deliverContinuationWake?.(sessionId, wake);
      },
    });
    return workflowRunsHandle;
  };
  const lazyWorkflowRuns: WorkflowRunsPort = {
    start: async (request) => (await ensureWorkflowRuns()).port.start(request),
    send: async (address, command) => (await ensureWorkflowRuns()).port.send(address, command),
    interrupt: async (address) => (await ensureWorkflowRuns()).port.interrupt(address),
    stop: async (targets, stop, opts) =>
      workflowRunsHandle === undefined
        ? undefined
        : (await workflowRunsHandle).port.stop(targets, stop, opts),
  };
  const channels =
    options.channels !== undefined ? createRuntimeChannelRegistry(options.channels) : undefined;
  const channelHost = channels !== undefined ? createActorChannelHost(channels) : undefined;
  const base = createRuntimeWithInit(input, options, {
    ...(channelHost !== undefined && { channelHost }),
    ...(channels !== undefined && { channels }),
    continuations: [workflowToolContinuationDriver],
    hostPorts: mergeCoreHost(createEveCoreHost(), {
      host: { stepLifecycle: lifecycle.port, workflowRuns: lazyWorkflowRuns },
    }),
    toCoreAgent: (agent, name) => {
      const resolved = unwrapAgent(agent);
      if (!("model" in resolved)) {
        return toServerCoreAgentInput(
          resolved.config,
          resolved.name ?? name,
          lifecycle,
          undefined,
          {
            appRoot: resolved.appRoot,
            resolveModel: resolved.resolveModel,
          },
        );
      }
      return toServerCoreAgentInput(resolved, name, lifecycle);
    },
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
        if (workflowRunsHandle !== undefined) {
          await (await workflowRunsHandle).close();
        }
        await base.close();
      } finally {
        await lifecycle.close();
      }
    },
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}
