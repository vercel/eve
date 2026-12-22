import "#runtime/register-eve-host.js";

import { McpToolCatalogAgentScopeKey } from "#connections/runtime/mcp-tool-catalog-cache.js";
import type { StepLifecyclePort, StepLifecycleScope } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import {
  AgentIdentityKey,
  ChannelInstrumentationKey,
  ConnectionRegistryKey,
  PendingSandboxStoppedKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  SessionIdKey,
  SessionKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import { installStack, readDefinitionsState, runEffects } from "#definitions/cached-slot.js";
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
import { eventsOf } from "#harness/publication.js";
import { currentProjection } from "#harness/session-machine/current.js";
import type { AuthorizationCallbackInput, SignInCompletions } from "#harness/types.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import type { SandboxStoppedData } from "#protocol/session-events/families/sandbox.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import { consumeAuthorizationCallbacks, dropClosedSignInResults } from "#runtime/auth-ports.js";
import { owningSandboxDefinition } from "#runtime/sandbox/registry.js";
import type { AgentSandbox } from "#runtime/sessions/session-agent.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import {
  clearSandboxRunning,
  isRetiredSandboxSessionState,
  recordPendingSandboxStopReason,
  recordReportedSandboxSession,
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
  readonly connections?: () => readonly ResolvedConnectionDefinition[] | undefined;
  readonly defaultModelId?: string;
  readonly nodeId?: string;
  readonly sandbox?: () => Promise<AgentSandbox | undefined>;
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

async function stopIdleSafe<T>(
  stopIdle: (opts: { readonly signal: AbortSignal }) => Promise<T>,
  sessionId: string | undefined,
  message: string,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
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
    return {
      ok: true,
      value: await Promise.race([stopIdle({ signal: controller.signal }), timedOut]),
    };
  } catch (error) {
    lifecycleLog.warn(message, { error, sessionId });
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

export function createRuntimeStepLifecycle(
  options: RuntimeStepLifecycleOptions = {},
): RuntimeStepLifecycle {
  type TimerIdleStopResult = {
    readonly ok: boolean;
    readonly stopped: SandboxStoppedData | undefined;
  };
  const trackedSandboxes = new Map<string, TrackedSandboxSession>();
  const idleSandboxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionIdleTimerKeys = new Map<string, string>();
  const pendingTimerIdleStops = new Map<string, Promise<TimerIdleStopResult>>();
  const sessionCallbackBaseUrls = new Map<string, string>();
  const explicitBaseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "") || undefined;

  const clearIdleTimer = (key: string | undefined) => {
    if (key === undefined) return;
    const existing = idleSandboxTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleSandboxTimers.delete(key);
    }
  };

  const clearSessionIdleTimer = (sessionId: string | undefined) => {
    if (sessionId === undefined) return;
    const key = sessionIdleTimerKeys.get(sessionId);
    if (key !== undefined) {
      clearIdleTimer(key);
      sessionIdleTimerKeys.delete(sessionId);
    }
  };

  const recordTimerIdleStop = (sessionId: string, pending: Promise<TimerIdleStopResult>) => {
    if (
      pendingTimerIdleStops.size >= MAX_TRACKED_ENTRIES &&
      !pendingTimerIdleStops.has(sessionId)
    ) {
      const oldest = pendingTimerIdleStops.keys().next().value;
      if (oldest !== undefined) pendingTimerIdleStops.delete(oldest);
    }
    pendingTimerIdleStops.set(sessionId, pending);
  };

  const takeTimerIdleStop = (sessionId: string): Promise<TimerIdleStopResult> | undefined => {
    const entry = pendingTimerIdleStops.get(sessionId);
    if (entry !== undefined) pendingTimerIdleStops.delete(sessionId);
    return entry;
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

    clearSessionIdleTimer(activeSessionId);
    const pendingTimerStop =
      activeSessionId === undefined ? undefined : takeTimerIdleStop(activeSessionId);
    const timerIdleStop = pendingTimerStop === undefined ? undefined : await pendingTimerStop;
    if (timerIdleStop !== undefined) {
      const stopped = timerIdleStop.stopped;
      const canPublishStopped =
        stopped !== undefined && currentProjection(ctx).view.session.status === "open";
      if (canPublishStopped) {
        const pending = ctx.get(PendingSandboxStoppedKey) ?? [];
        pending.push(stopped);
        ctx.setVirtualContext(PendingSandboxStoppedKey, pending);
      }
      const withoutRunning = clearSandboxRunning(hydratedSession.sandboxState);
      const cleared = canPublishStopped
        ? recordReportedSandboxSession(withoutRunning, stopped.usage.providerSessionId)
        : timerIdleStop.ok
          ? recordPendingSandboxStopReason(withoutRunning, "idle")
          : withoutRunning;
      hydratedSession = { ...hydratedSession, sandboxState: cleared };
      ctx.set(PersistedSandboxStateKey, cleared ?? null);
      ctx.delete(SandboxIdleDeadlineKey);
    }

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
    const connectionRegistry = createStepConnectionRegistry(ctx, resources?.connections?.());
    if (connectionRegistry) ctx.setVirtualContext(ConnectionRegistryKey, connectionRegistry);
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
      const result = await stopIdleSafe(
        (opts) => ensuredSandbox.stopIdle(opts),
        activeSessionId,
        "failed to stop an idle inline sandbox; provider timeout still applies",
      );
      const stopped = result.ok ? result.value : undefined;
      const canPublishStopped =
        stopped !== undefined && currentProjection(ctx).view.session.status === "open";
      if (canPublishStopped) {
        const pending = ctx.get(PendingSandboxStoppedKey) ?? [];
        pending.push(stopped);
        ctx.setVirtualContext(PendingSandboxStoppedKey, pending);
      }
      stoppedIdleInStep = true;
      const withoutRunning = clearSandboxRunning(target.sandboxState);
      const cleared = canPublishStopped
        ? recordReportedSandboxSession(withoutRunning, stopped.usage.providerSessionId)
        : result.ok
          ? recordPendingSandboxStopReason(withoutRunning, "idle")
          : withoutRunning;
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

    await installStack(ctx, harness);

    const syncSandboxState = async () => {
      if (sandboxCreated) {
        ctx.set(PersistedSandboxStateKey, await sandboxCreated.value.captureState());
      }
    };

    return definedFields<StepLifecycleScope>({
      checkpoint: syncSandboxState,
      async commit(nextSession) {
        dropClosedSignInResults(ctx);
        let committed = nextSession;
        if (sandboxCreated && sandboxProvider.commit) {
          committed = await sandboxProvider.commit(sandboxCreated.value, committed);
          if (stoppedIdleInStep && sandboxCreated.value.peek?.() === null) {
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
              const timerSessionId = activeSessionId;
              clearIdleTimer(key);
              if (timerSessionId !== undefined) {
                if (
                  sessionIdleTimerKeys.size >= MAX_TRACKED_ENTRIES &&
                  !sessionIdleTimerKeys.has(timerSessionId)
                ) {
                  const oldest = sessionIdleTimerKeys.keys().next().value;
                  if (oldest !== undefined) sessionIdleTimerKeys.delete(oldest);
                }
                sessionIdleTimerKeys.set(timerSessionId, key);
              }
              const timer = setTimeout(() => {
                idleSandboxTimers.delete(key);
                if (
                  timerSessionId !== undefined &&
                  sessionIdleTimerKeys.get(timerSessionId) === key
                ) {
                  sessionIdleTimerKeys.delete(timerSessionId);
                }
                const stopping = stopIdleSafe(
                  (opts) => ensuredSandbox.stopIdle(opts),
                  timerSessionId,
                  "failed to stop an idle inline sandbox on timer; provider timeout still applies",
                ).then((result) => ({
                  ok: result.ok,
                  stopped: result.ok ? result.value : undefined,
                }));
                if (timerSessionId !== undefined) {
                  recordTimerIdleStop(timerSessionId, stopping);
                }
                void stopping;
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
      },
      idleWakeAt: () => computedIdleWakeAt,
      async onEnd(reason) {
        if (activeSessionId !== undefined) {
          clearSessionIdleTimer(activeSessionId);
          sessionCallbackBaseUrls.delete(activeSessionId);
          pendingTimerIdleStops.delete(activeSessionId);
        }
        if (!sandboxCreated) return;
        try {
          const current = await sandboxCreated.value.captureState();
          if (current.session !== null && isRetiredSandboxSessionState(current.session)) return;
          const stopped = await ctx.get(SandboxTerminalCleanupKey)?.(
            reason === "failed" ? "failed" : "completed",
          );
          if (stopped !== undefined && stopped.length > 0) {
            const pending = ctx.get(PendingSandboxStoppedKey) ?? [];
            pending.push(...stopped);
            ctx.setVirtualContext(PendingSandboxStoppedKey, pending);
          }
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
      sessionIdleTimerKeys.clear();
      pendingTimerIdleStops.clear();
      for (const entry of trackedSandboxes.values()) sandboxConnectionPool.discardSession(entry);
      trackedSandboxes.clear();
      sessionCallbackBaseUrls.clear();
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
