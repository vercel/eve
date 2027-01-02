import "#hosts/register-eve-host.js";

import { McpToolCatalogAgentScopeKey } from "#connections/runtime/mcp-tool-catalog-cache.js";
import type { StepLifecyclePort, StepLifecycleScope } from "#context/core-host.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import {
  AgentIdentityKey,
  ChannelInstrumentationKey,
  ConnectionRegistryKey,
  ParentSessionKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  SessionCallbackKey,
  SessionIdKey,
  SessionKey,
  SessionTraceSeedKey,
  TaskOutputObserverKey,
  ToolChannelKey,
  ToolStubsKey,
  ToolStubStateKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { readDefinitionsState } from "#definitions/definitions-state.js";
import { channelOf } from "#definitions/frame.js";
import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import { forwardSessionInput } from "#execution/forward-session-input.js";
import { restoreStack, runEffects } from "#runtime-stack/runtime-effects.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { ResumeSignInKey } from "#execution/hitl/sign-in-callbacks.js";
import { postSessionCallbackRequest } from "#execution/session-callback-request.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import {
  connectionProvider,
  createStepConnectionRegistry,
} from "#execution/session/step-scope/providers/connection.js";
import {
  createStepSandboxAccess,
  sandboxProvider,
} from "#execution/session/step-scope/providers/sandbox.js";
import { sessionProvider } from "#execution/session/step-scope/providers/session.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { toolStubPlayback } from "#execution/tool-stub-host.js";
import { observeToolOutput } from "#tool-stubs/execute.js";
import { createInProcessToolStubs } from "#tool-stubs/in-process-host.js";
import { eventsOf } from "#harness/publication.js";
import { currentProjection, liveProjection } from "#harness/session-machine/current.js";
import type { AuthorizationCallbackInput, SignInCompletions } from "#harness/types.js";
import {
  REMOTE_CALLBACK_NOT_PENDING,
  REMOTE_CALLBACK_NOT_PENDING_MESSAGE,
} from "#protocol/remote-agent-protocol.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { failure, reply, replyText } from "#protocol/session-projection/ui-selectors.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { consumeAuthorizationCallbacks, dropClosedSignInResults } from "#connections/auth-ports.js";
import {
  bindSessionInstrumentation,
  initializeSessionInstrumentation,
} from "#instrumentation/runtime.js";
import { owningSandboxDefinition } from "#sandbox/registry.js";
import { ChannelKey } from "#execution/session/channel-key.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { SubscriptionRuntimeTargetKey } from "#execution/subscriptions/runtime-target.js";
import { ScheduleDispatchTargetKey } from "#schedules/runtime/collection-client.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import {
  clearSandboxRunning,
  isRetiredSandboxSessionState,
  type SandboxState,
} from "#sandbox/state.js";
import { definedFields } from "#shared/objects.js";

import { extractSessionIdFromAuthHookToken } from "./oauth-callback.js";

export const ActiveNodeResourcesKey = new ContextKey<InlineNodeResources>(
  "eve.runtime.activeNodeResources",
);
const PersistedSandboxStateKey = new ContextKey<SandboxState | null>("eve.runtime.sandboxState", {
  persistence: "durable",
});
const PersistedEffectLineKey = new ContextKey<number>("eve.runtime.effectLineSeq", {
  persistence: "durable",
});
const PersistedCallbackReportedUsageKey = new ContextKey<TokenUsage>(
  "eve.runtime.callbackReportedUsage",
  { persistence: "durable" },
);
const SandboxIdleDeadlineKey = new ContextKey<number>("eve.runtime.sandboxIdleDeadline", {
  persistence: "durable",
});
const IDLE_STOP_TIMEOUT_MS = 120_000;
const MAX_TRACKED_ENTRIES = 2048;
const lifecycleLog = createLogger("hosts.runtime.step-lifecycle");

import type {
  InlineNodeResources,
  RuntimeStepLifecycle,
  RuntimeStepLifecycleOptions,
} from "#runtime-stack/step-lifecycle-types.js";

export type { InlineNodeResources, RuntimeStepLifecycle, RuntimeStepLifecycleOptions };

interface TrackedSandboxSession {
  readonly ownerNodeId: string;
  readonly provider: SandboxProviderRuntime;
  readonly sessionId: string;
}

function defaultEnvCallbackBaseUrl() {
  const configured = process.env.EVE_CALLBACK_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const vercelUrl = process.env.VERCEL_URL?.trim();
  return vercelUrl
    ? `https://${vercelUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`
    : undefined;
}

async function stopIdleSafe(
  stopIdle: (opts: { readonly signal: AbortSignal }) => Promise<void>,
  sessionId: string | undefined,
  message: string,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `The sandbox provider did not stop the idle sandbox within ${IDLE_STOP_TIMEOUT_MS / 1000} seconds.`,
      );
      controller.abort(error);
      reject(error);
    }, IDLE_STOP_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([stopIdle({ signal: controller.signal }), timedOut]);
  } catch (error) {
    lifecycleLog.warn(message, { error, sessionId });
  } finally {
    clearTimeout(timer);
  }
}

const CALLBACK_NOT_PENDING_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

function diffTokenUsage(total: TokenUsage, previous: TokenUsage | undefined): TokenUsage {
  if (previous === undefined) {
    return {
      cacheReadTokens: total.cacheReadTokens,
      cacheWriteTokens: total.cacheWriteTokens,
      ...(total.costUsd !== undefined && { costUsd: total.costUsd }),
      inputTokens: total.inputTokens,
      ...(total.marketCostUsd !== undefined && { marketCostUsd: total.marketCostUsd }),
      outputTokens: total.outputTokens,
    };
  }
  const costDelta =
    total.costUsd !== undefined ? Math.max(0, total.costUsd - (previous.costUsd ?? 0)) : undefined;
  const marketCostDelta =
    total.marketCostUsd !== undefined
      ? Math.max(0, total.marketCostUsd - (previous.marketCostUsd ?? 0))
      : undefined;
  return {
    cacheReadTokens: Math.max(0, total.cacheReadTokens - previous.cacheReadTokens),
    cacheWriteTokens: Math.max(0, total.cacheWriteTokens - previous.cacheWriteTokens),
    ...(costDelta !== undefined && { costUsd: costDelta }),
    inputTokens: Math.max(0, total.inputTokens - previous.inputTokens),
    ...(marketCostDelta !== undefined && { marketCostUsd: marketCostDelta }),
    outputTokens: Math.max(0, total.outputTokens - previous.outputTokens),
  };
}

async function isCallbackNotPendingResponse(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const text = await response.text().catch(() => "");
  if (!text) return false;
  try {
    const body = JSON.parse(text) as { readonly code?: unknown; readonly error?: unknown };
    return (
      body.code === REMOTE_CALLBACK_NOT_PENDING ||
      body.error === REMOTE_CALLBACK_NOT_PENDING_MESSAGE
    );
  } catch {
    return false;
  }
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function postTurnCompletedCallback(input: {
  readonly abortSignal?: AbortSignal;
  readonly body: Record<string, unknown>;
  readonly sessionId: string;
  readonly url: string;
}): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await postSessionCallbackRequest({
      body: input.body,
      url: input.url,
    });
    if (response.ok) return;
    if (await isCallbackNotPendingResponse(response)) {
      const delay = CALLBACK_NOT_PENDING_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined && !input.abortSignal?.aborted) {
        await sleepWithAbort(delay, input.abortSignal);
        if (!input.abortSignal?.aborted) continue;
      }
      lifecycleLog.info("remote turn caller no longer waits for this result", {
        sessionId: input.sessionId,
      });
      return;
    }
    throw new Error(`Remote turn callback failed with HTTP ${response.status}.`);
  }
}

export function createRuntimeStepLifecycle(
  options: RuntimeStepLifecycleOptions = {},
): RuntimeStepLifecycle {
  const trackedSandboxes = new Map<string, TrackedSandboxSession>();
  const idleSandboxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionTimeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionCallbackBaseUrls = new Map<string, string>();
  const sessionNodeResources = new Map<string, InlineNodeResources>();
  const sessionActiveContexts = new Map<string, ContextReader>();
  const pendingExpiry = new Set<string>();
  const ownsToolStubs = options.toolStubs === undefined;
  const toolStubs = options.toolStubs ?? createInProcessToolStubs();
  const explicitBaseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "") || undefined;
  let closed = false;

  const clearIdleTimer = (key: string | undefined) => {
    if (key === undefined) return;
    const existing = idleSandboxTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleSandboxTimers.delete(key);
    }
  };

  const clearSessionTimeoutTimer = (sessionId: string | undefined) => {
    if (sessionId === undefined) return;
    const existing = sessionTimeoutTimers.get(sessionId);
    if (existing !== undefined) {
      clearTimeout(existing);
      sessionTimeoutTimers.delete(sessionId);
    }
  };

  const armSessionTimeoutTimer = (sessionId: string, timeoutMs: number) => {
    if (closed || options.endSession === undefined) return;
    clearSessionTimeoutTimer(sessionId);
    const MAX_TIMEOUT_MS = 2_147_483_647;
    const deadline = Date.now() + timeoutMs;
    const schedule = () => {
      sessionTimeoutTimers.delete(sessionId);
      if (closed) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        void options.endSession!(sessionId).catch((error: unknown) => {
          lifecycleLog.warn("failed to end timed-out session", { error, sessionId });
        });
        return;
      }
      const timer = setTimeout(schedule, Math.min(remaining, MAX_TIMEOUT_MS));
      timer.unref?.();
      sessionTimeoutTimers.set(sessionId, timer);
    };
    schedule();
  };

  const openStepWith = async (
    {
      ctx,
      harness,
      input,
      now,
      session,
    }: Parameters<NonNullable<StepLifecyclePort["openStep"]>>[0],
    resources?: InlineNodeResources,
  ): Promise<StepLifecycleScope> => {
    const stepNow = now ?? (() => Date.now());
    if (ctx.get(ChannelInstrumentationKey) === undefined) {
      ctx.set(ChannelInstrumentationKey, { kind: "runtime", metadata: {} });
    }
    const activeSessionId = ctx.get(SessionIdKey);
    if (activeSessionId !== undefined && activeSessionId.length > 0) {
      if (
        sessionActiveContexts.size >= MAX_TRACKED_ENTRIES &&
        !sessionActiveContexts.has(activeSessionId)
      ) {
        const oldest = sessionActiveContexts.keys().next().value;
        if (oldest !== undefined) sessionActiveContexts.delete(oldest);
      }
      sessionActiveContexts.set(activeSessionId, ctx);
    }
    if (resources !== undefined) {
      ctx.setVirtualContext(ActiveNodeResourcesKey, resources);
      if (activeSessionId !== undefined && activeSessionId.length > 0) {
        if (
          sessionNodeResources.size >= MAX_TRACKED_ENTRIES &&
          !sessionNodeResources.has(activeSessionId)
        ) {
          const oldest = sessionNodeResources.keys().next().value;
          if (oldest !== undefined) sessionNodeResources.delete(oldest);
        }
        sessionNodeResources.set(activeSessionId, resources);
      }
    }
    const parentSession =
      activeSessionId !== undefined ? options.parentSessionFor?.(activeSessionId) : undefined;
    if (parentSession !== undefined && ctx.get(ParentSessionKey) === undefined) {
      ctx.set(ParentSessionKey, parentSession);
    }
    if (
      activeSessionId?.includes(SUBAGENT_SESSION_MARKER) === true ||
      activeSessionId?.startsWith("wf_agent_") === true ||
      ctx.get(ParentSessionKey) !== undefined ||
      ctx.get(SessionCallbackKey) !== undefined
    ) {
      const existingToolChannel = ctx.get(ToolChannelKey);
      ctx.setVirtualContext(ToolChannelKey, {
        get channel() {
          return existingToolChannel !== undefined ? existingToolChannel.channel : channelOf(ctx);
        },
        to: createToolChannelTo({
          createRuntime: () => {
            throw new Error("Cross-channel delivery is unavailable in a delegated session.");
          },
          delegated: true,
          loadAgent: () => {
            throw new Error("Cross-channel delivery is unavailable in a delegated session.");
          },
        }),
      });
    }
    clearSessionTimeoutTimer(activeSessionId);
    const parentSandbox =
      activeSessionId !== undefined ? options.parentSandboxFor?.(activeSessionId) : undefined;
    if (parentSandbox !== undefined) {
      const existingChannel = ctx.get(ChannelKey);
      const existingState =
        existingChannel !== undefined &&
        typeof existingChannel.state === "object" &&
        existingChannel.state !== null
          ? (existingChannel.state as Record<string, unknown>)
          : undefined;
      if (existingState?.sandboxSessionId === undefined) {
        ctx.setVirtualContext(ChannelKey, {
          ...(existingChannel ?? { kind: "subagent" }),
          state: {
            ...existingState,
            ...(parentSandbox.parentSandboxState !== undefined && {
              parentSandboxState: parentSandbox.parentSandboxState,
            }),
            sandboxSessionId: parentSandbox.parentSessionId,
          },
        });
      }
    }
    const activeToolStubs =
      (input?.toolStubs as import("#tool-stubs/types.js").StubScope | undefined) ??
      ctx.get(ToolStubsKey);
    if (activeToolStubs !== undefined) {
      ctx.set(ToolStubsKey, activeToolStubs);
      const stubOwnerSessionId = activeToolStubs.rootSessionId ?? activeSessionId ?? "";
      toolStubs.ensure(activeToolStubs, stubOwnerSessionId, ctx.get(ToolStubStateKey));
      const basePlayback = toolStubPlayback(toolStubs, activeToolStubs);
      const syncToolStubState = () => {
        const snapshot = toolStubs.snapshot(activeToolStubs.token);
        if (snapshot !== undefined) ctx.set(ToolStubStateKey, snapshot);
      };
      ctx.setVirtualContext(ToolStubPlaybackKey, {
        call: async (call) => {
          const result = await basePlayback.call(call);
          syncToolStubState();
          return result;
        },
        fail: async (callId, error) => {
          await basePlayback.fail(callId, error);
          syncToolStubState();
        },
      });
      ctx.setVirtualContext(TaskOutputObserverKey, observeToolOutput);
    }
    const callbackBaseUrl =
      explicitBaseUrl ??
      defaultEnvCallbackBaseUrl() ??
      (activeSessionId !== undefined ? sessionCallbackBaseUrls.get(activeSessionId) : undefined);
    if (callbackBaseUrl !== undefined) {
      ctx.setVirtualContext(CallbackBaseUrlKey, callbackBaseUrl);
    }
    if (options.deliverAuthorizationCallback) {
      ctx.setVirtualContext(ResumeSignInKey, async (token, payload) => {
        const targetSessionId = extractSessionIdFromAuthHookToken(token);
        if (!targetSessionId) return;
        for (const entry of payload.payloads) {
          const cb = entry.authorizationCallback as AuthorizationCallbackInput | undefined;
          if (!cb || typeof cb.attemptId !== "string") continue;
          await options.deliverAuthorizationCallback!(targetSessionId, {
            attemptId: cb.attemptId,
            callback: cb.callback,
            connectionName: cb.connectionName,
            ...(cb.source !== undefined && { source: cb.source }),
          });
        }
      });
    }

    const persistedSandbox = ctx.get(PersistedSandboxStateKey);
    let hydratedSession =
      session.sandboxState !== undefined || persistedSandbox == null
        ? session
        : { ...session, sandboxState: persistedSandbox };

    let signInCompletions: SignInCompletions | undefined;
    let stepInput = input;
    if (stepInput?.authorizationCallbacks?.length) {
      ({
        session: hydratedSession,
        signInCompletions,
        stepInput,
      } = consumeAuthorizationCallbacks({
        ctx,
        input: stepInput,
        session: hydratedSession,
      }));
    } else {
      dropClosedSignInResults(ctx, hydratedSession.state);
    }

    ctx.setVirtualContext(
      SessionKey,
      sessionProvider.create(ctx, hydratedSession, stepInput?.metadata).value,
    );
    if (resources?.agentId !== undefined && resources.nodeId !== undefined) {
      ctx.setVirtualContext(McpToolCatalogAgentScopeKey, {
        agentId: resources.catalogScopeId ?? resources.agentId,
        nodeId: resources.nodeId,
      });
    }
    const resolvedConnections = resources?.connections?.();
    const connectionRegistry = createStepConnectionRegistry(ctx, resolvedConnections);
    if (connectionRegistry) ctx.setVirtualContext(ConnectionRegistryKey, connectionRegistry);
    if (
      (resources?.channels !== undefined && resources.channels.length > 0) ||
      (resolvedConnections !== undefined && resolvedConnections.length > 0)
    ) {
      const servedAgentId = ctx.get(SessionAgentKey)?.source?.agentId;
      ctx.setVirtualContext(SubscriptionRuntimeTargetKey, {
        ...(servedAgentId !== undefined && { agentId: servedAgentId }),
        channels: resources?.channels ?? [],
        connections: resolvedConnections ?? [],
      });
    }
    if (
      (resources?.channels !== undefined && resources.channels.length > 0) ||
      (resources?.scheduleCollections !== undefined && resources.scheduleCollections.length > 0)
    ) {
      ctx.setVirtualContext(ScheduleDispatchTargetKey, {
        channels: resources?.channels ?? [],
      });
    }
    if (resources?.agentId !== undefined) {
      const existing = ctx.get(AgentIdentityKey);
      if (
        !existing ||
        (resources.defaultModelId !== undefined && existing.defaultModelId === undefined)
      ) {
        ctx.setVirtualContext(
          AgentIdentityKey,
          definedFields({
            ...(existing ??
              definedFields({
                id: resources.agentId,
                name: resources.agentName,
                nodeId: resources.nodeId,
              })),
            defaultModelId: resources.defaultModelId,
          }),
        );
      }
    }

    const instrumentationAgentName =
      ctx.get(AgentIdentityKey)?.name ??
      ctx.get(AgentIdentityKey)?.id ??
      resources?.agentName ??
      resources?.agentId ??
      "eve";
    const existingTraceSeed = ctx.get(SessionTraceSeedKey);
    const traceDecision =
      existingTraceSeed?.decision ??
      initializeSessionInstrumentation({
        agentName: instrumentationAgentName,
        ctx,
      });
    const configuredRetention = options.retention?.(activeSessionId);
    const shouldExpireOnEnd =
      configuredRetention === 0 ||
      (options.defaultZeroRetention === true &&
        configuredRetention === undefined &&
        !(
          traceDecision.action === "record" &&
          traceDecision.recordInputs &&
          traceDecision.recordOutputs
        ));

    const boundInstrumentation = bindSessionInstrumentation({
      agentName: instrumentationAgentName,
      ctx,
      rootSessionId: hydratedSession.rootSessionId ?? hydratedSession.sessionId,
      sessionId: hydratedSession.sessionId,
    });

    const sandboxCreated = await createStepSandboxAccess(
      ctx,
      hydratedSession,
      resources?.sandbox ? { nodeId: resources.nodeId, sandbox: resources.sandbox } : undefined,
    );
    const ensuredSandbox = sandboxCreated?.value;
    let trackedSandboxKey: string | undefined;
    if (sandboxCreated) {
      ctx.setVirtualContext(SandboxKey, sandboxCreated.value);
      const owner = owningSandboxDefinition(sandboxCreated.sandbox.registry.sandbox);
      if (owner?.kind === "independent") {
        const ownerNodeId = sandboxCreated.nodeId;
        const sessionId = ctx.require(SessionIdKey);
        trackedSandboxKey = `${ownerNodeId}\0${sessionId}`;
        clearIdleTimer(trackedSandboxKey);
        trackedSandboxes.delete(trackedSandboxKey);
        trackedSandboxes.set(trackedSandboxKey, {
          ownerNodeId,
          provider: getSandboxEnvironmentRuntime(owner.environment),
          sessionId,
        });
        if (trackedSandboxes.size > MAX_TRACKED_ENTRIES) {
          const oldest = trackedSandboxes.keys().next().value;
          if (oldest && oldest !== trackedSandboxKey) {
            clearIdleTimer(oldest);
            trackedSandboxes.delete(oldest);
          }
        }
      }
    }

    let computedIdleWakeAt: number | undefined;
    let stoppedIdleInStep = false;
    const stopSandboxIdleNow = async (target: typeof hydratedSession) => {
      if (!ensuredSandbox) return target;
      await stopIdleSafe(
        (opts) => ensuredSandbox.stopIdle(opts),
        activeSessionId,
        "failed to stop an idle inline sandbox; provider timeout still applies",
      );
      stoppedIdleInStep = true;
      const cleared = clearSandboxRunning(target.sandboxState);
      ctx.set(PersistedSandboxStateKey, cleared ?? null);
      ctx.delete(SandboxIdleDeadlineKey);
      return { ...target, sandboxState: cleared };
    };

    const savedIdleDeadline = ctx.get(SandboxIdleDeadlineKey);
    if (input !== undefined) {
      ctx.delete(SandboxIdleDeadlineKey);
    } else if (
      savedIdleDeadline !== undefined &&
      hydratedSession.sandboxState?.running !== undefined
    ) {
      if (savedIdleDeadline <= stepNow() && sandboxCreated) {
        hydratedSession = await stopSandboxIdleNow(hydratedSession);
      } else if (savedIdleDeadline > stepNow()) {
        computedIdleWakeAt = savedIdleDeadline;
      }
    }

    const deploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
    const liveProj = liveProjection(ctx);
    await restoreStack(ctx, {
      conversation: hydratedSession.history,
      harness,
      restoreLive: liveProj !== undefined && activeTurnIdOf(liveProj) !== undefined,
      revision: deploymentId ? `deployment:${deploymentId}` : undefined,
    });

    const syncSandboxState = async () => {
      if (sandboxCreated) {
        ctx.set(PersistedSandboxStateKey, await sandboxCreated.value.captureState());
      }
    };

    let keepLive = false;

    return definedFields<StepLifecycleScope>({
      checkpoint: syncSandboxState,
      async commit(nextSession) {
        dropClosedSignInResults(ctx);
        const commitProj = currentProjection(ctx);
        keepLive =
          activeTurnIdOf(commitProj) !== undefined && commitProj.view.session.status !== "ended";
        let committed = nextSession;
        if (sandboxCreated && sandboxProvider.commit) {
          committed = await sandboxProvider.commit(sandboxCreated.value, committed);
          if (stoppedIdleInStep) {
            committed = { ...committed, sandboxState: clearSandboxRunning(committed.sandboxState) };
          }
          ctx.set(PersistedSandboxStateKey, committed.sandboxState ?? null);
        }
        if (ensuredSandbox) {
          const proj = currentProjection(ctx);
          const idleTimeoutMs = ensuredSandbox.idleTimeoutMs;
          const idleOrParked =
            activeTurnIdOf(proj) === undefined || openRequests(proj.view).length > 0;
          if (
            proj.view.session.status === "ended" ||
            !committed.sandboxState?.running ||
            idleTimeoutMs === undefined
          ) {
            clearIdleTimer(trackedSandboxKey);
            ctx.delete(SandboxIdleDeadlineKey);
            computedIdleWakeAt = undefined;
          } else if (idleOrParked && idleTimeoutMs <= 0) {
            clearIdleTimer(trackedSandboxKey);
            committed = await stopSandboxIdleNow(committed);
            computedIdleWakeAt = undefined;
          } else if (idleOrParked) {
            const deadline = stepNow() + idleTimeoutMs;
            computedIdleWakeAt = deadline;
            ctx.set(SandboxIdleDeadlineKey, deadline);
            if (trackedSandboxKey !== undefined) {
              const key = trackedSandboxKey;
              clearIdleTimer(key);
              const timer = setTimeout(() => {
                idleSandboxTimers.delete(key);
                void stopIdleSafe(
                  (opts) => ensuredSandbox.stopIdle(opts),
                  activeSessionId,
                  "failed to stop an idle inline sandbox on timer; provider timeout still applies",
                );
              }, idleTimeoutMs);
              timer.unref?.();
              idleSandboxTimers.set(key, timer);
            }
          }
        }
        if (activeSessionId !== undefined) {
          const timeoutMs = options.sessionTimeoutMs?.(activeSessionId);
          const isIdle =
            commitProj.view.session.status !== "ended" &&
            activeTurnIdOf(commitProj) === undefined &&
            openRequests(commitProj.view).length === 0;
          if (
            isIdle &&
            typeof timeoutMs === "number" &&
            Number.isFinite(timeoutMs) &&
            timeoutMs > 0
          ) {
            armSessionTimeoutTimer(activeSessionId, timeoutMs);
          } else {
            clearSessionTimeoutTimer(activeSessionId);
          }
        }
        return committed;
      },
      async dispose() {
        if (activeSessionId !== undefined && sessionActiveContexts.get(activeSessionId) === ctx) {
          sessionActiveContexts.delete(activeSessionId);
        }
        if (sandboxCreated) await sandboxProvider.dispose?.(sandboxCreated.value);
        if (connectionRegistry) await connectionProvider.dispose?.(connectionRegistry);
        await boundInstrumentation?.flush?.();
        if (!keepLive && activeSessionId !== undefined && activeSessionId.length > 0) {
          forgetSessionLive(activeSessionId);
        }
      },
      idleWakeAt: () => computedIdleWakeAt,
      instrumentation: boundInstrumentation?.prepareExecution(),
      ...(boundInstrumentation !== undefined && {
        wrapHandleEvent: (handleEvent) =>
          boundInstrumentation.createHandleEvent({ handleEvent }) ?? handleEvent,
      }),
      async onEnd(reason) {
        if (activeSessionId !== undefined) {
          sessionCallbackBaseUrls.delete(activeSessionId);
          sessionNodeResources.delete(activeSessionId);
          sessionActiveContexts.delete(activeSessionId);
          clearSessionTimeoutTimer(activeSessionId);
          options.onSessionEnd?.(activeSessionId);
          if (shouldExpireOnEnd) {
            if (pendingExpiry.size >= MAX_TRACKED_ENTRIES) {
              const oldest = pendingExpiry.values().next().value;
              if (oldest !== undefined) pendingExpiry.delete(oldest);
            }
            pendingExpiry.add(activeSessionId);
          }
          const inProcessSubscriptions = (globalThis as Record<PropertyKey, unknown>)[
            Symbol.for("eve.in-process-subscriptions")
          ] as { readonly retireSession?: (sessionId: string) => Promise<void> } | undefined;
          if (inProcessSubscriptions?.retireSession !== undefined) {
            await inProcessSubscriptions.retireSession(activeSessionId).catch((error: unknown) => {
              lifecycleLog.warn("failed to retire in-process session subscriptions", {
                error,
                sessionId: activeSessionId,
              });
            });
          }
        }
        if (!sandboxCreated) return;
        try {
          const current = await sandboxCreated.value.captureState();
          if (current.session !== null && isRetiredSandboxSessionState(current.session)) return;
          await ctx.get(SandboxTerminalCleanupKey)?.(reason === "failed" ? "failed" : "completed");
          await syncSandboxState();
        } finally {
          if (trackedSandboxKey !== undefined) {
            clearIdleTimer(trackedSandboxKey);
            const entry = trackedSandboxes.get(trackedSandboxKey);
            trackedSandboxes.delete(trackedSandboxKey);
            if (entry) sandboxConnectionPool.discardSession(entry);
          }
        }
      },
      requestedEnd: () => readDefinitionsState(ctx).sessionEnd,
      async rollback(error) {
        if (sandboxCreated) await sandboxProvider.rollback?.(sandboxCreated.value, error);
        if (connectionRegistry) await connectionProvider.rollback?.(connectionRegistry, error);
      },
      session: hydratedSession,
      signInCompletions,
      stepInput: stepInput !== input ? stepInput : undefined,
    });
  };

  const onPublish: NonNullable<StepLifecyclePort["onPublish"]> = async ({
    abortSignal,
    cancelTurn,
    ctx,
    harness,
    history,
    publication,
    view,
  }) => {
    const progress = !Array.isArray(publication);
    const events = eventsOf(publication);
    if (!events.length) return;
    const line = (ctx.get(PersistedEffectLineKey) ?? 0) + 1;
    if (!progress) ctx.set(PersistedEffectLineKey, line);
    const at = new Date().toISOString();
    const written: WrittenEvent[] = events.map((event, index) => ({
      event: { ...event, meta: { at, position: { index, line } } },
      position: { index, line },
      progress,
      view,
    }));
    await runEffects(
      ctx,
      { abortSignal, cancelBeforeTurn: cancelTurn, cancelTurn, conversation: history, written },
      harness,
    );
    const sessionCallback = ctx.get(SessionCallbackKey);
    if (!progress && sessionCallback !== undefined) {
      const sessionId = ctx.get(SessionIdKey) ?? "";
      for (const event of events) {
        if (event.type === "interaction.opened") {
          await forwardSessionInput(ctx, event).catch((error: unknown) => {
            lifecycleLog.warn("remote interaction callback failed", { error, sessionId });
          });
        } else if (event.type === "turn.settled") {
          const turnId = event.data.turnId;
          const turnParts = reply(view, turnId);
          const dataPart = turnParts.find((part) => part.kind === "result");
          const rawOutput =
            dataPart !== undefined ? dataPart.value : (replyText(view, turnId) ?? null);
          const usage = diffTokenUsage(
            view.usage.total,
            ctx.get(PersistedCallbackReportedUsageKey),
          );
          ctx.set(PersistedCallbackReportedUsageKey, view.usage.total);
          const turnFailure = failure(view, turnId);
          const outcome =
            event.data.outcome === "completed"
              ? {
                  kind: "parked" as const,
                  result: { kind: "succeeded" as const, output: rawOutput },
                  usageDelta: usage,
                }
              : event.data.outcome === "cancelled"
                ? {
                    kind: "parked" as const,
                    result: { kind: "cancelled" as const },
                    usageDelta: usage,
                  }
                : {
                    kind: "parked" as const,
                    result: {
                      error: {
                        code: turnFailure?.code ?? "TURN_FAILED",
                        message: turnFailure?.message ?? "The remote agent turn failed.",
                      },
                      kind: "failed" as const,
                    },
                    usageDelta: usage,
                  };
          const output =
            event.data.outcome === "completed"
              ? rawOutput
              : {
                  code: turnFailure?.code ?? "TURN_FAILED",
                  message:
                    event.data.outcome === "cancelled"
                      ? "The agent invocation was cancelled."
                      : (turnFailure?.message ?? "The remote agent turn failed."),
                };
          await postTurnCompletedCallback({
            abortSignal: event.data.outcome === "cancelled" ? undefined : abortSignal,
            body: {
              callId: sessionCallback.callId,
              kind: "turn.completed",
              outcome,
              output,
              sessionId,
              subagentName: sessionCallback.subagentName,
            },
            sessionId,
            url: sessionCallback.url,
          }).catch((error: unknown) => {
            lifecycleLog.warn("remote turn callback failed", { error, sessionId });
          });
        }
      }
    }
  };

  let latestNodeResources: InlineNodeResources | undefined;
  const bindNode = (resources?: InlineNodeResources): StepLifecyclePort => {
    if (resources !== undefined) latestNodeResources = resources;
    return {
      onPublish,
      openStep: (stepArgs) => openStepWith(stepArgs, resources),
    };
  };

  return {
    activeContextFor: (sessionId) => sessionActiveContexts.get(sessionId),
    bindNode,
    consumePendingExpiry: (sessionId) => pendingExpiry.delete(sessionId),
    nodeResources: () => latestNodeResources,
    nodeResourcesFor: (sessionId) => sessionNodeResources.get(sessionId),
    async close() {
      closed = true;
      for (const timer of idleSandboxTimers.values()) clearTimeout(timer);
      idleSandboxTimers.clear();
      for (const timer of sessionTimeoutTimers.values()) clearTimeout(timer);
      sessionTimeoutTimers.clear();
      for (const entry of trackedSandboxes.values()) sandboxConnectionPool.discardSession(entry);
      trackedSandboxes.clear();
      sessionCallbackBaseUrls.clear();
      sessionNodeResources.clear();
      pendingExpiry.clear();
      if (ownsToolStubs) toolStubs.clear();
    },
    port: bindNode(),
    toolStubs,
    setCallbackBaseUrl(baseUrl: string, sessionId?: string) {
      if (!sessionId) return;
      const normalized = baseUrl.trim().replace(/\/+$/, "");
      if (!normalized) return;
      if (sessionCallbackBaseUrls.size >= MAX_TRACKED_ENTRIES) {
        const oldest = sessionCallbackBaseUrls.keys().next().value;
        if (oldest !== undefined) sessionCallbackBaseUrls.delete(oldest);
      }
      sessionCallbackBaseUrls.set(sessionId, normalized);
    },
  };
}
