import "#runtime/register-eve-host.js";

import type { StepLifecyclePort, StepLifecycleScope } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import { createLogger } from "#context/logging.js";
import {
  AgentIdentityKey,
  ChannelInstrumentationKey,
  ConnectionRegistryKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  SessionIdKey,
  SessionKey,
} from "#context/keys.js";
import { McpToolCatalogAgentScopeKey } from "#connections/runtime/mcp-tool-catalog-cache.js";
import {
  connectionProvider,
  createStepConnectionRegistry,
} from "#execution/session/step-scope/providers/connection.js";
import {
  createStepSandboxAccess,
  sandboxProvider,
} from "#execution/session/step-scope/providers/sandbox.js";
import { sessionProvider } from "#execution/session/step-scope/providers/session.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import { installStack, readDefinitionsState, runEffects } from "#definitions/cached-slot.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { ResumeSignInKey } from "#execution/hitl/sign-in-callbacks.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { eventsOf } from "#harness/publication.js";
import { currentProjection } from "#harness/session-machine/current.js";
import type { AuthorizationCallbackInput, SignInCompletions } from "#harness/types.js";
import { consumeAuthorizationCallbacks, dropClosedSignInResults } from "#runtime/auth-ports.js";
import { owningSandboxDefinition } from "#runtime/sandbox/registry.js";
import type { AgentSandbox } from "#runtime/sessions/session-agent.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import {
  clearSandboxRunning,
  isRetiredSandboxSessionState,
  type SandboxState,
} from "#sandbox/state.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";

import { extractSessionIdFromAuthHookToken } from "./oauth-callback.js";

const PersistedSandboxStateKey = new ContextKey<SandboxState | null>("eve.runtime.sandboxState");
const PersistedEffectLineKey = new ContextKey<number>("eve.runtime.effectLineSeq");
const SandboxIdleDeadlineKey = new ContextKey<number>("eve.runtime.sandboxIdleDeadline");
const IDLE_STOP_TIMEOUT_MS = 120_000;
const lifecycleLog = createLogger("hosts.runtime.step-lifecycle");

async function withinIdleStopTimeout(stop: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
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
    await Promise.race([stop(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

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

const MAX_SESSION_CALLBACK_BASE_URLS = 2048;
const MAX_TRACKED_SANDBOXES = 2048;

function defaultEnvCallbackBaseUrl(): string | undefined {
  const configured = process.env.EVE_CALLBACK_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) return `https://${vercelUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  return undefined;
}

export function createRuntimeStepLifecycle(
  options: RuntimeStepLifecycleOptions = {},
): RuntimeStepLifecycle {
  const trackedSandboxes = new Map<string, TrackedSandboxSession>();
  const idleSandboxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionCallbackBaseUrls = new Map<string, string>();
  const clearIdleTimer = (key: string | undefined) => {
    if (key === undefined) return;
    const existing = idleSandboxTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleSandboxTimers.delete(key);
    }
  };
  const explicitBaseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "");

  const resolveCallbackBaseUrl = (sessionId: string | undefined): string | undefined =>
    (explicitBaseUrl && explicitBaseUrl.length > 0 ? explicitBaseUrl : undefined) ??
    defaultEnvCallbackBaseUrl() ??
    (sessionId !== undefined ? sessionCallbackBaseUrls.get(sessionId) : undefined);

  const openStepWith = async (
    stepArgs: Parameters<NonNullable<StepLifecyclePort["openStep"]>>[0],
    resources?: InlineNodeResources,
  ): Promise<StepLifecycleScope> => {
    const { ctx, harness, input, now, session } = stepArgs;
    const stepNow = now ?? (() => Date.now());
    if (ctx.get(ChannelInstrumentationKey) === undefined) {
      ctx.set(ChannelInstrumentationKey, { kind: "runtime", metadata: {} });
    }
    const activeSessionId = ctx.get(SessionIdKey);
    const callbackBaseUrl = resolveCallbackBaseUrl(activeSessionId);
    if (callbackBaseUrl !== undefined && ctx.get(CallbackBaseUrlKey) === undefined) {
      ctx.set(CallbackBaseUrlKey, callbackBaseUrl);
    }
    if (options.deliverAuthorizationCallback !== undefined) {
      ctx.setVirtualContext(ResumeSignInKey, async (token, payload) => {
        const targetSessionId = extractSessionIdFromAuthHookToken(token);
        if (targetSessionId === undefined) return;
        for (const entry of payload.payloads) {
          const cb = entry.authorizationCallback as AuthorizationCallbackInput | undefined;
          if (cb === undefined || cb === null || typeof cb.attemptId !== "string") continue;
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
    if (
      stepInput?.authorizationCallbacks !== undefined &&
      stepInput.authorizationCallbacks.length > 0
    ) {
      const consumed = consumeAuthorizationCallbacks({
        ctx,
        input: stepInput,
        session: hydratedSession,
      });
      hydratedSession = consumed.session;
      signInCompletions = consumed.signInCompletions;
      stepInput = consumed.stepInput;
    }

    const sessionCreated = sessionProvider.create(ctx, hydratedSession);
    ctx.setVirtualContext(SessionKey, sessionCreated.value);

    if (resources?.agentId !== undefined && resources.nodeId !== undefined) {
      ctx.setVirtualContext(McpToolCatalogAgentScopeKey, {
        agentId: resources.catalogScopeId ?? resources.agentId,
        nodeId: resources.nodeId,
      });
    }

    const connectionRegistry = createStepConnectionRegistry(ctx, resources?.connections?.());
    if (connectionRegistry !== undefined) {
      ctx.setVirtualContext(ConnectionRegistryKey, connectionRegistry);
    }
    if (resources?.agentId !== undefined) {
      const existing = ctx.get(AgentIdentityKey);
      if (
        existing === undefined ||
        (resources.defaultModelId !== undefined && existing.defaultModelId === undefined)
      ) {
        ctx.setVirtualContext(AgentIdentityKey, {
          ...(existing ?? {
            id: resources.agentId,
            ...(resources.agentName !== undefined && { name: resources.agentName }),
            ...(resources.nodeId !== undefined && { nodeId: resources.nodeId }),
          }),
          ...(resources.defaultModelId !== undefined && {
            defaultModelId: resources.defaultModelId,
          }),
        });
      }
    }

    const sandboxCreated = await createStepSandboxAccess(
      ctx,
      hydratedSession,
      resources?.sandbox !== undefined
        ? { nodeId: resources.nodeId, sandbox: resources.sandbox }
        : undefined,
    );
    const ensuredSandbox = sandboxCreated?.value;
    let trackedSandboxKey: string | undefined;
    if (sandboxCreated !== undefined) {
      ctx.setVirtualContext(SandboxKey, sandboxCreated.value);
      const owner = owningSandboxDefinition(sandboxCreated.sandbox.registry.sandbox);
      if (owner?.kind === "independent") {
        const provider = getSandboxEnvironmentRuntime(owner.environment);
        const ownerNodeId = sandboxCreated.nodeId;
        const sessionId = ctx.require(SessionIdKey);
        trackedSandboxKey = `${ownerNodeId}\0${sessionId}`;
        clearIdleTimer(trackedSandboxKey);
        trackedSandboxes.delete(trackedSandboxKey);
        trackedSandboxes.set(trackedSandboxKey, {
          ownerNodeId,
          provider,
          sessionId,
        });
        if (trackedSandboxes.size > MAX_TRACKED_SANDBOXES) {
          const oldest = trackedSandboxes.keys().next().value;
          if (oldest !== undefined && oldest !== trackedSandboxKey) {
            clearIdleTimer(oldest);
            trackedSandboxes.delete(oldest);
          }
        }
      }
    }

    let computedIdleWakeAt: number | undefined;
    let stoppedIdleInStep = false;
    const stopSandboxIdleNow = async (
      targetSession: typeof hydratedSession,
    ): Promise<typeof hydratedSession> => {
      if (ensuredSandbox === undefined) return targetSession;
      try {
        await withinIdleStopTimeout((signal) => ensuredSandbox.stopIdle({ signal }));
      } catch (error) {
        lifecycleLog.warn("failed to stop an idle inline sandbox; provider timeout still applies", {
          error,
          sessionId: activeSessionId,
        });
      }
      stoppedIdleInStep = true;
      const cleared = clearSandboxRunning(targetSession.sandboxState);
      ctx.set(PersistedSandboxStateKey, cleared ?? null);
      ctx.delete(SandboxIdleDeadlineKey);
      return { ...targetSession, sandboxState: cleared };
    };

    const savedIdleDeadline = ctx.get(SandboxIdleDeadlineKey);
    const hasInputWork = input !== undefined;
    if (!hasInputWork && savedIdleDeadline !== undefined) {
      if (
        savedIdleDeadline <= stepNow() &&
        hydratedSession.sandboxState?.running !== undefined &&
        sandboxCreated !== undefined
      ) {
        hydratedSession = await stopSandboxIdleNow(hydratedSession);
      } else if (
        savedIdleDeadline > stepNow() &&
        hydratedSession.sandboxState?.running !== undefined
      ) {
        computedIdleWakeAt = savedIdleDeadline;
      }
    } else if (hasInputWork) {
      ctx.delete(SandboxIdleDeadlineKey);
    }

    await installStack(ctx, harness);

    const syncSandboxState = async (): Promise<void> => {
      if (sandboxCreated === undefined) return;
      const captured = await sandboxCreated.value.captureState();
      ctx.set(PersistedSandboxStateKey, captured);
    };

    return {
      async checkpoint() {
        await syncSandboxState();
      },
      async commit(nextSession) {
        dropClosedSignInResults(ctx);
        let committed = nextSession;
        if (sandboxCreated !== undefined && sandboxProvider.commit !== undefined) {
          committed = await sandboxProvider.commit(sandboxCreated.value, committed);
          if (stoppedIdleInStep) {
            committed = {
              ...committed,
              sandboxState: clearSandboxRunning(committed.sandboxState),
            };
          }
          ctx.set(PersistedSandboxStateKey, committed.sandboxState ?? null);
        }
        if (ensuredSandbox !== undefined) {
          const proj = currentProjection(ctx);
          const endedNow = proj.view.session.status === "ended";
          const running = committed.sandboxState?.running !== undefined;
          const idleTimeoutMs = ensuredSandbox.idleTimeoutMs;
          const idleOrParked =
            activeTurnIdOf(proj) === undefined || openRequests(proj.view).length > 0;
          if (endedNow || !running || idleTimeoutMs === undefined) {
            clearIdleTimer(trackedSandboxKey);
            ctx.delete(SandboxIdleDeadlineKey);
            computedIdleWakeAt = undefined;
          } else if (idleTimeoutMs <= 0 && idleOrParked) {
            clearIdleTimer(trackedSandboxKey);
            committed = await stopSandboxIdleNow(committed);
            computedIdleWakeAt = undefined;
          } else if (idleTimeoutMs > 0 && idleOrParked) {
            const deadline = stepNow() + idleTimeoutMs;
            computedIdleWakeAt = deadline;
            ctx.set(SandboxIdleDeadlineKey, deadline);
            if (trackedSandboxKey !== undefined) {
              const key = trackedSandboxKey;
              clearIdleTimer(key);
              const access = ensuredSandbox;
              const timer = setTimeout(() => {
                idleSandboxTimers.delete(key);
                void withinIdleStopTimeout((signal) => access.stopIdle({ signal })).catch(
                  (error: unknown) => {
                    lifecycleLog.warn(
                      "failed to stop an idle inline sandbox on timer; provider timeout still applies",
                      { error, sessionId: activeSessionId },
                    );
                  },
                );
              }, idleTimeoutMs);
              timer.unref?.();
              idleSandboxTimers.set(key, timer);
            }
          }
        }
        return committed;
      },
      idleWakeAt() {
        return computedIdleWakeAt;
      },
      async dispose() {
        if (sandboxCreated !== undefined) {
          await sandboxProvider.dispose?.(sandboxCreated.value);
        }
        if (connectionRegistry !== undefined) {
          await connectionProvider.dispose?.(connectionRegistry);
        }
      },
      async onEnd(reason) {
        if (activeSessionId !== undefined) {
          sessionCallbackBaseUrls.delete(activeSessionId);
        }
        if (sandboxCreated === undefined) return;
        try {
          const current = await sandboxCreated.value.captureState();
          if (current.session !== null && isRetiredSandboxSessionState(current.session)) return;
          const cleanup = ctx.get(SandboxTerminalCleanupKey);
          await cleanup?.(reason === "failed" ? "failed" : "completed");
          await syncSandboxState();
        } finally {
          if (trackedSandboxKey !== undefined) {
            clearIdleTimer(trackedSandboxKey);
            const entry = trackedSandboxes.get(trackedSandboxKey);
            trackedSandboxes.delete(trackedSandboxKey);
            if (entry !== undefined) sandboxConnectionPool.discardSession(entry);
          }
        }
      },
      requestedEnd() {
        return readDefinitionsState(ctx).sessionEnd;
      },
      async rollback(error) {
        if (sandboxCreated !== undefined) {
          await sandboxProvider.rollback?.(sandboxCreated.value, error);
        }
        if (connectionRegistry !== undefined) {
          await connectionProvider.rollback?.(connectionRegistry, error);
        }
      },
      session: hydratedSession,
      ...(signInCompletions !== undefined && { signInCompletions }),
      ...(stepInput !== input && { stepInput }),
    };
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
    if (events.length === 0) return;
    const line = (ctx.get(PersistedEffectLineKey) ?? 0) + 1;
    if (!progress) ctx.set(PersistedEffectLineKey, line);
    const at = new Date().toISOString();
    const written: WrittenEvent[] = events.map((event, index) => {
      const position = { index, line };
      return {
        event: { ...event, meta: { at, position } },
        position,
        progress,
        view,
      };
    });
    await runEffects(
      ctx,
      {
        abortSignal,
        cancelBeforeTurn: cancelTurn,
        cancelTurn,
        conversation: history,
        written,
      },
      harness,
    );
  };

  const port: StepLifecyclePort = {
    onPublish,
    openStep: (stepArgs) => openStepWith(stepArgs),
  };

  return {
    bindNode(resources) {
      return {
        onPublish,
        openStep: (stepArgs) => openStepWith(stepArgs, resources),
      };
    },
    async close() {
      for (const timer of idleSandboxTimers.values()) {
        clearTimeout(timer);
      }
      idleSandboxTimers.clear();
      for (const entry of trackedSandboxes.values()) {
        sandboxConnectionPool.discardSession(entry);
      }
      trackedSandboxes.clear();
      sessionCallbackBaseUrls.clear();
    },
    port,
    setCallbackBaseUrl(baseUrl: string, sessionId?: string) {
      if (sessionId === undefined || sessionId.length === 0) return;
      const normalized = baseUrl.trim().replace(/\/+$/, "");
      if (normalized.length === 0) return;
      if (sessionCallbackBaseUrls.size >= MAX_SESSION_CALLBACK_BASE_URLS) {
        const oldest = sessionCallbackBaseUrls.keys().next().value;
        if (oldest !== undefined) sessionCallbackBaseUrls.delete(oldest);
      }
      sessionCallbackBaseUrls.set(sessionId, normalized);
    },
  };
}
