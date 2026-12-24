import type { RelayedInteractionEvent, SessionAuthContext } from "#channel/types.js";
import { mergeCoreHost, type WorkflowRunsPort } from "#context/core-host.js";
import type { AgentSessionModelSelection } from "#tools/workflow-definition.js";
import { registerHost } from "#execution/hosts.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { RuntimeAgentDefinition } from "./blueprint.js";
import { createActorChannelHost, createRuntimeChannelRegistry } from "./channel-dispatch.js";
import { createEmbeddedRuntime } from "./channel-route.js";
import { createRuntimeWithInit } from "./create-runtime.js";
import { memory } from "./fenced-strategy.js";
import {
  getRuntimeBackend,
  registerLoadedAgent,
  registerRuntimeBackend,
  unwrapAgent,
  type RuntimeBackend,
} from "./internal.js";
import { toServerCoreAgentInput } from "./lower-agent-config.js";
import { extractSessionIdFromAuthHookToken, handleRuntimeOAuthCallback } from "./oauth-callback.js";
import { createRuntimeStepLifecycle } from "./step-lifecycle.js";
import type { AgentOptions, AgentResolver, EveRuntime, RuntimeAgentInput } from "./types.js";
import { createInProcessWorkflowRunsPort } from "./workflow-host.js";

const PARENT_SANDBOX_SYMBOL = Symbol.for("eve.sandbox-parent-definition");

export interface InternalServerAgentOptions {
  readonly channelAliases?: Map<string, string>;
  readonly onChildSession?: (
    sessionId: string,
    auth: SessionAuthContext | null,
  ) => Promise<void> | void;
  readonly workflowRuns?: boolean;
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

export function createServerAgent(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions = {},
  internalOptions: InternalServerAgentOptions = {},
): EveRuntime {
  const workflowRuns = internalOptions.workflowRuns === true;
  const sharedStorage = options.storage ?? memory();
  const effectiveOptions: AgentOptions = { ...options, storage: sharedStorage };
  let backend!: RuntimeBackend;
  const lifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl: effectiveOptions.callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await backend.deliverAuthorizationCallback?.(sessionId, callback);
    },
  });
  let baseRuntime!: EveRuntime;
  let workflowRunsHandle:
    | Promise<{ readonly port: WorkflowRunsPort; close(): Promise<void> }>
    | undefined;
  const childRuntimes = new Map<string, EveRuntime>();
  const childSessionRuntime = new Map<string, EveRuntime>();

  const resolveRootSource = () => {
    if (typeof input === "function") return undefined;
    const resolved = unwrapAgent(input);
    return "model" in resolved
      ? { appRoot: undefined, config: resolved, resolveModel: undefined }
      : { appRoot: resolved.appRoot, config: resolved.config, resolveModel: resolved.resolveModel };
  };

  const resolveStaticAgents = (): Readonly<Record<string, { readonly description: string }>> => {
    const out: Record<string, { readonly description: string }> = {};
    const root = resolveRootSource();
    if (root === undefined) {
      out.agent = { description: "Delegate a task to a copy of this agent." };
      return out;
    }
    const def = root.config;
    out.agent = {
      description:
        typeof def.description === "string" && def.description.trim().length > 0
          ? def.description
          : "Delegate a task to a copy of this agent.",
    };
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
    return out;
  };

  const runtimeForAgentTarget = (
    name: string | undefined,
    modelOverride?: AgentSessionModelSelection,
  ): EveRuntime => {
    const hasOverrides = modelOverride !== undefined;
    if ((name === undefined || name === "agent") && !hasOverrides) {
      return baseRuntime;
    }
    const root = resolveRootSource();
    if (root === undefined) {
      if (name === undefined || name === "agent") return baseRuntime;
      throw new Error(`Unknown subagent "${name}".`);
    }
    const targetName = name ?? "agent";
    const key = `${targetName}:${JSON.stringify(modelOverride ?? null)}`;
    const cached = childRuntimes.get(key);
    if (cached !== undefined) return cached;

    let targetDef: RuntimeAgentDefinition;
    if (targetName === "agent") {
      targetDef = root.config;
    } else {
      const subEntry = root.config.subagents?.[targetName];
      if (subEntry === undefined || typeof subEntry !== "object" || subEntry === null) {
        throw new Error(`Unknown subagent "${targetName}".`);
      }
      const rawSub = subEntry as Partial<RuntimeAgentDefinition>;
      const usesParentSandbox =
        rawSub.sandbox === undefined ||
        (typeof rawSub.sandbox === "function" &&
          Reflect.get(rawSub.sandbox, PARENT_SANDBOX_SYMBOL) === true);
      targetDef = {
        ...rawSub,
        model: rawSub.model ?? root.config.model,
        ...(rawSub.modelContextWindowTokens === undefined &&
          root.config.modelContextWindowTokens !== undefined && {
            modelContextWindowTokens: root.config.modelContextWindowTokens,
          }),
        ...(rawSub.limits?.sessionUsage === undefined &&
          root.config.limits?.sessionUsage !== undefined && {
            limits: { ...rawSub.limits, sessionUsage: root.config.limits.sessionUsage },
          }),
        ...(usesParentSandbox &&
          root.config.sandbox !== undefined && { sandbox: root.config.sandbox }),
      } as RuntimeAgentDefinition;
    }
    const configured = {
      ...targetDef,
      ...(modelOverride !== undefined &&
        (typeof modelOverride === "string"
          ? { model: modelOverride }
          : {
              model: modelOverride.model,
              ...(modelOverride.modelContextWindowTokens !== undefined && {
                modelContextWindowTokens: modelOverride.modelContextWindowTokens,
              }),
              ...(modelOverride.modelOptions !== undefined && {
                modelOptions: modelOverride.modelOptions,
              }),
              ...(modelOverride.reasoning !== undefined && {
                reasoning: modelOverride.reasoning,
              }),
            })),
    } as RuntimeAgentDefinition;
    const childInput: RuntimeAgentInput =
      root.appRoot !== undefined || root.resolveModel !== undefined
        ? registerLoadedAgent({
            ...(root.appRoot !== undefined && { appRoot: root.appRoot }),
            config: configured,
            id: targetName,
            name: targetName,
            resolveModel: root.resolveModel ?? resolveRuntimeModelReference,
          })
        : configured;
    const childRuntime = createServerAgent(
      childInput,
      {
        ...(effectiveOptions.callbackBaseUrl !== undefined && {
          callbackBaseUrl: effectiveOptions.callbackBaseUrl,
        }),
        ...(effectiveOptions.resolveModel !== undefined && {
          resolveModel: effectiveOptions.resolveModel,
        }),
        storage: sharedStorage,
      },
      {
        ...(internalOptions.channelAliases !== undefined && {
          channelAliases: internalOptions.channelAliases,
        }),
        ...(internalOptions.onChildSession !== undefined && {
          onChildSession: internalOptions.onChildSession,
        }),
        workflowRuns,
      },
    );
    childRuntimes.set(key, childRuntime);
    return childRuntime;
  };

  const collectChildTurnResult = async (
    sessionId: string,
    delivery: Awaited<ReturnType<ReturnType<EveRuntime["session"]>["send"]>>,
  ) => {
    const result = await delivery.result();
    const byId = new Map(result.interactions.map((item) => [item.interactionId, item]));
    const events: RelayedInteractionEvent[] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    for await (const event of delivery.stream()) {
      if (event.type === "usage.recorded") {
        inputTokens += event.data.usage.inputTokens;
        outputTokens += event.data.usage.outputTokens;
        cacheReadTokens += event.data.usage.cacheReadTokens;
        cacheWriteTokens += event.data.usage.cacheWriteTokens;
      } else if (result.status === "awaiting-input" && event.type === "interaction.opened") {
        const item = byId.get(event.data.interactionId);
        if (item !== undefined) {
          events.push({
            ...event,
            data: {
              ...event.data,
              origin: event.data.origin ?? {
                ...(item.call !== undefined && { call: item.call }),
                interactionId: event.data.interactionId,
                sessionId,
              },
            },
          });
        }
      }
    }
    const usage: TokenUsage = {
      cacheReadTokens,
      cacheWriteTokens,
      inputTokens,
      outputTokens,
    };
    return {
      data: result.data,
      error: result.error,
      ...(result.status === "awaiting-input" && { interactions: events }),
      reply: result.reply,
      status: result.status,
      usage,
    };
  };

  const ensureWorkflowRuns = () => {
    workflowRunsHandle ??= createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: resolveStaticAgents(),
        cancel: async (id) => {
          const rt = childSessionRuntime.get(id) ?? baseRuntime;
          await rt.session(id).cancel();
        },
        end: async (id) => {
          const rt = childSessionRuntime.get(id) ?? baseRuntime;
          childSessionRuntime.delete(id);
          await rt.session(id).end();
        },
        respond: async (id, answers, respondOptions) => {
          const rt = childSessionRuntime.get(id) ?? baseRuntime;
          const delivery = await rt.session(id).respond(answers, {
            ...(respondOptions?.auth !== undefined && { auth: respondOptions.auth }),
          });
          return await collectChildTurnResult(id, delivery);
        },
        send: async (id, message, sendOptions) => {
          const isNewChild = !childSessionRuntime.has(id);
          const rt =
            childSessionRuntime.get(id) ??
            runtimeForAgentTarget(sendOptions?.name, sendOptions?.model);
          childSessionRuntime.set(id, rt);
          if (isNewChild) {
            await internalOptions.onChildSession?.(id, sendOptions?.auth ?? null);
          }
          const delivery = await rt.session(id).send(message, {
            ...(sendOptions?.auth !== undefined && { auth: sendOptions.auth }),
            ...(sendOptions?.outputSchema !== undefined && {
              outputSchema: sendOptions.outputSchema,
            }),
          });
          return await collectChildTurnResult(id, delivery);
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
    effectiveOptions.channels !== undefined
      ? createRuntimeChannelRegistry(effectiveOptions.channels, internalOptions.channelAliases)
      : undefined;
  let embeddedForCrossChannel: ReturnType<typeof createEmbeddedRuntime> | undefined;
  const channelHost =
    channels !== undefined
      ? createActorChannelHost(channels, {
          getRuntime: () =>
            baseRuntime === undefined
              ? undefined
              : (embeddedForCrossChannel ??= createEmbeddedRuntime(baseRuntime)),
        })
      : undefined;
  const base = createRuntimeWithInit(input, effectiveOptions, {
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
            ...(workflowRuns && { workflowRuns: true }),
          },
        );
      }
      return toServerCoreAgentInput(
        resolved,
        name,
        lifecycle,
        undefined,
        workflowRuns ? { workflowRuns: true } : undefined,
      );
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
        await Promise.allSettled([...childRuntimes.values()].map((child) => child.close()));
        childRuntimes.clear();
        childSessionRuntime.clear();
      } finally {
        await lifecycle.close();
      }
    },
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}
