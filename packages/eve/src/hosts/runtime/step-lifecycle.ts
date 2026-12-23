import "#hosts/register-eve-host.js";

import { McpToolCatalogAgentScopeKey } from "#connections/runtime/mcp-tool-catalog-cache.js";
import type { StepLifecyclePort, StepLifecycleScope } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import {
  AgentIdentityKey,
  ChannelInstrumentationKey,
  ConnectionRegistryKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  SessionIdKey,
  SessionKey,
  TaskOutputObserverKey,
  ToolStubsKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import {
  forgetSessionLive,
  readDefinitionsState,
  restoreStack,
  runEffects,
} from "#definitions/cached-slot.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { ResumeSignInKey } from "#execution/hitl/sign-in-callbacks.js";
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
import type { WrittenEvent } from "#protocol/session-event.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { consumeAuthorizationCallbacks, dropClosedSignInResults } from "#connections/auth-ports.js";
import { bindSessionInstrumentation } from "#instrumentation/runtime.js";
import { owningSandboxDefinition } from "#sandbox/registry.js";
import type { AgentSandbox } from "#execution/session/session-agent.js";
import type {
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedScheduleCollection,
} from "#compiler/types.js";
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

const PersistedSandboxStateKey = new ContextKey<SandboxState | null>("eve.runtime.sandboxState");
const PersistedEffectLineKey = new ContextKey<number>("eve.runtime.effectLineSeq");
const SandboxIdleDeadlineKey = new ContextKey<number>("eve.runtime.sandboxIdleDeadline");
const IDLE_STOP_TIMEOUT_MS = 120_000;
const MAX_TRACKED_ENTRIES = 2048;
const lifecycleLog = createLogger("hosts.runtime.step-lifecycle");

interface TrackedSandboxSession {
  readonly ownerNodeId: string;
  readonly provider: SandboxProviderRuntime;
  readonly sessionId: string;
}

export interface RuntimeStepLifecycleOptions {
  readonly callbackBaseUrl?: string;
  readonly deliverAuthorizationCallback?: (
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ) => Promise<void>;
}

export interface InlineNodeResources {
  readonly agentId?: string;
  readonly agentName?: string;
  readonly catalogScopeId?: string;
  readonly channels?: readonly ResolvedChannelDefinition[];
  readonly connections?: () => readonly ResolvedConnectionDefinition[] | undefined;
  readonly defaultModelId?: string;
  readonly nodeId?: string;
  readonly sandbox?: () => Promise<AgentSandbox | undefined>;
  readonly scheduleCollections?: readonly ResolvedScheduleCollection[];
}

export interface RuntimeStepLifecycle {
  readonly port: StepLifecyclePort;
  bindNode(resources: InlineNodeResources): StepLifecyclePort;
  setCallbackBaseUrl(baseUrl: string, sessionId?: string): void;
  close(): Promise<void>;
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

export function createRuntimeStepLifecycle(
  options: RuntimeStepLifecycleOptions = {},
): RuntimeStepLifecycle {
  const trackedSandboxes = new Map<string, TrackedSandboxSession>();
  const idleSandboxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionCallbackBaseUrls = new Map<string, string>();
  const toolStubs = createInProcessToolStubs();
  const explicitBaseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "") || undefined;

  const clearIdleTimer = (key: string | undefined) => {
    if (key === undefined) return;
    const existing = idleSandboxTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleSandboxTimers.delete(key);
    }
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
    const activeToolStubs =
      (input?.toolStubs as import("#tool-stubs/types.js").StubScope | undefined) ??
      ctx.get(ToolStubsKey);
    if (activeToolStubs !== undefined) {
      ctx.set(ToolStubsKey, activeToolStubs);
      toolStubs.ensure(activeToolStubs, activeToolStubs.rootSessionId ?? activeSessionId ?? "");
      ctx.setVirtualContext(ToolStubPlaybackKey, toolStubPlayback(toolStubs, activeToolStubs));
      ctx.setVirtualContext(TaskOutputObserverKey, observeToolOutput);
    }
    const callbackBaseUrl =
      explicitBaseUrl ??
      defaultEnvCallbackBaseUrl() ??
      (activeSessionId !== undefined ? sessionCallbackBaseUrls.get(activeSessionId) : undefined);
    if (callbackBaseUrl !== undefined && ctx.get(CallbackBaseUrlKey) === undefined) {
      ctx.set(CallbackBaseUrlKey, callbackBaseUrl);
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
    }

    ctx.setVirtualContext(SessionKey, sessionProvider.create(ctx, hydratedSession).value);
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

    const boundInstrumentation = bindSessionInstrumentation({
      agentName:
        ctx.get(AgentIdentityKey)?.name ??
        ctx.get(AgentIdentityKey)?.id ??
        resources?.agentName ??
        resources?.agentId ??
        "eve",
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
        return committed;
      },
      async dispose() {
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
        if (activeSessionId !== undefined) sessionCallbackBaseUrls.delete(activeSessionId);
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
  };

  const bindNode = (resources?: InlineNodeResources): StepLifecyclePort => ({
    onPublish,
    openStep: (stepArgs) => openStepWith(stepArgs, resources),
  });

  return {
    bindNode,
    async close() {
      for (const timer of idleSandboxTimers.values()) clearTimeout(timer);
      idleSandboxTimers.clear();
      for (const entry of trackedSandboxes.values()) sandboxConnectionPool.discardSession(entry);
      trackedSandboxes.clear();
      sessionCallbackBaseUrls.clear();
      toolStubs.clear();
    },
    port: bindNode(),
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
