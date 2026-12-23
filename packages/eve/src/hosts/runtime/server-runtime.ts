import { mergeCoreHost, type WorkflowRunsPort } from "#context/core-host.js";
import { registerHost } from "#execution/hosts.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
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
import { extractSessionIdFromAuthHookToken, handleRuntimeOAuthCallback } from "./oauth-callback.js";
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
  let baseRuntime!: EveRuntime;
  let workflowRunsHandle:
    | Promise<{ readonly port: WorkflowRunsPort; close(): Promise<void> }>
    | undefined;
  const resolveStaticAgents = (): Readonly<Record<string, { readonly description: string }>> => {
    const out: Record<string, { readonly description: string }> = {
      agent: { description: "Delegate a task to a copy of this agent." },
    };
    if (typeof input !== "function") {
      const resolved = unwrapAgent(input);
      const def = "model" in resolved ? resolved : resolved.config;
      if (def.subagents !== undefined) {
        for (const [subName, subDef] of Object.entries(def.subagents)) {
          const desc =
            typeof subDef === "object" &&
            subDef !== null &&
            "description" in subDef &&
            typeof subDef.description === "string"
              ? subDef.description
              : `Delegate to ${subName}.`;
          out[subName] = { description: desc };
        }
      }
    }
    return out;
  };
  const ensureWorkflowRuns = () => {
    workflowRunsHandle ??= createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: resolveStaticAgents(),
        cancel: async (id) => {
          await baseRuntime.session(id).cancel();
        },
        end: async (id) => {
          await baseRuntime.session(id).end();
        },
        send: async (id, message, sendOptions) => {
          const delivery = await baseRuntime.session(id).send(message, {
            ...(sendOptions?.auth !== undefined && { auth: sendOptions.auth }),
            ...(sendOptions?.outputSchema !== undefined && {
              outputSchema: sendOptions.outputSchema,
            }),
          });
          return await delivery.result();
        },
      },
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
            inProcessWorkflowRuns: true,
            resolveModel: resolved.resolveModel,
          },
        );
      }
      return toServerCoreAgentInput(resolved, name, lifecycle, undefined, {
        inProcessWorkflowRuns: true,
      });
    },
  });
  const innerBackend = getRuntimeBackend(base);
  baseRuntime = base;
  backend = {
    ...innerBackend,
    handleAuthorizationCallback: (request, params, ctx) =>
      handleRuntimeOAuthCallback(request, params, innerBackend, ctx),
    setCallbackBaseUrl: (baseUrl, sessionId) => lifecycle.setCallbackBaseUrl(baseUrl, sessionId),
  };
  const unregisterHost = registerHost({
    cancelRun: () => undefined,
    async deliver(token, payload) {
      const sessionId = extractSessionIdFromAuthHookToken(token);
      if (
        sessionId === undefined ||
        innerBackend.hasPendingSignIn === undefined ||
        innerBackend.deliverAuthorizationCallback === undefined
      ) {
        return undefined;
      }
      const payloads =
        typeof payload === "object" &&
        payload !== null &&
        Array.isArray((payload as { readonly payloads?: unknown }).payloads)
          ? (payload as { readonly payloads: readonly unknown[] }).payloads
          : [];
      let delivered = false;
      for (const entry of payloads) {
        const cb =
          typeof entry === "object" && entry !== null
            ? (entry as { readonly authorizationCallback?: AuthorizationCallbackInput })
                .authorizationCallback
            : undefined;
        if (cb === undefined || typeof cb.attemptId !== "string") continue;
        if (!(await innerBackend.hasPendingSignIn(sessionId, cb.connectionName, cb.attemptId))) {
          continue;
        }
        await innerBackend.deliverAuthorizationCallback(sessionId, cb);
        delivered = true;
      }
      return delivered ? "delivered" : undefined;
    },
    runEnded: () => undefined,
  });
  const runtime: EveRuntime = {
    ...base,
    async close() {
      unregisterHost();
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
