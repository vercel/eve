import "#hosts/register-eve-host.js";

import {
  createCrossChannelToFn,
  toCrossChannelTargets,
  type CrossChannelToFn,
} from "#channel/cross-channel-receive.js";
import { buildChannelInstrumentationProjection } from "#channel/instrumentation.js";
import { withLiveChannelState, type LiveChannelStateHandle } from "#channel/live-channel-state.js";
import type {
  ChannelInstrumentationProjection,
  Runtime,
  SessionAuthContext,
  SessionParent,
} from "#channel/types.js";
import { McpToolCatalogAgentScopeKey } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import type { StepLifecyclePort, StepLifecycleScope } from "#context/core-host.js";
import { ContextKey, resolveKey } from "#context/key.js";
import {
  AgentIdentityKey,
  AuthKey,
  ChannelInstrumentationKey,
  ConnectionRegistryKey,
  OccurrenceIdKey,
  ParentSessionKey,
  PendingDataPublicationsKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  ScheduleIdKey,
  ScheduleInstanceKey,
  SessionIdKey,
  SessionInboxKey,
  SessionKey,
  TaskOutputObserverKey,
  ToolChannelKey,
  ToolStubsKey,
} from "#context/keys.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import { createLogger } from "#context/logging.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import {
  forgetSessionLive,
  installStack,
  readDefinitionsState,
  restoreStack,
  runEffects,
} from "#definitions/cached-slot.js";
import { channelOf } from "#definitions/frame.js";
import { bindSessionInstrumentation } from "#instrumentation/runtime.js";
import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import { LiveStepScopeKey } from "#execution/core/step-session.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { ResumeSignInKey } from "#execution/hitl/sign-in-callbacks.js";
import { activeSessionRuntime } from "#execution/hosts.js";
import {
  resolveVercelProductionCallbackBaseUrl,
  resolveWorkflowCallbackBaseUrl,
} from "#execution/workflow-callback-url.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import type { ChannelAdapter } from "#channel/adapter.js";
import { startSessionPrewarmers } from "#execution/session/step-scope/prewarm.js";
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
import { toolStubPlayback, type ToolStubHost } from "#execution/tool-stub-host.js";
import { eventsOf } from "#harness/publication.js";
import { currentProjection } from "#harness/session-machine/current.js";
import { isBetweenTurns, storedProjection } from "#harness/session-machine/view.js";
import type {
  AuthorizationCallbackInput,
  SessionStateMap,
  SignInCompletions,
} from "#harness/types.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import type { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import { activeTurnIdOf, latestTurnIdOf } from "#protocol/session-projection.js";
import { consumeAuthorizationCallbacks, dropClosedSignInResults } from "#connections/auth-ports.js";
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
  markSandboxRunning,
  type SandboxState,
} from "#sandbox/state.js";
import { definedFields } from "#shared/objects.js";
import { observeToolOutput } from "#tool-stubs/execute.js";
import {
  getInProcessToolStubSession,
  openInProcessToolStubSession,
} from "#tool-stubs/in-process-state.js";
import { StubPlayback, type StubPlaybackSnapshot } from "#tool-stubs/playback.js";
import type { StubScope } from "#tool-stubs/types.js";

import { extractSessionIdFromAuthHookToken } from "./oauth-callback.js";

export const CALLBACK_BASE_URL_STATE_KEY = "eve.runtime.callbackBaseUrl";
export const DEFERRED_PREWARM_DATA_KEY = "eve.runtime.deferredPrewarmData";
export const DELETED_USER_STATE_KEYS_STATE_KEY = "eve.runtime.deletedUserStateKeys";
export const INITIAL_HISTORY_STATE_KEY = "eve.runtime.initialHistory";
export const SUBAGENT_RUNTIME_TARGET_STATE_KEY = "eve.runtime.subagentTarget";
export type DeferredCustomDataPayload = ReturnType<typeof validateCustomDataPayload>;
export const DeferredPrewarmDataKey = new ContextKey<readonly DeferredCustomDataPayload[]>(
  DEFERRED_PREWARM_DATA_KEY,
);
const DeletedUserStateKeysKey = new ContextKey<readonly string[]>(
  DELETED_USER_STATE_KEYS_STATE_KEY,
);
const InitialHistoryKey = new ContextKey<unknown>(INITIAL_HISTORY_STATE_KEY);
new ContextKey<unknown>(SUBAGENT_RUNTIME_TARGET_STATE_KEY);

export function resolveInstalledEveVersion(): string | undefined {
  const ua = createEveCoreHost().telemetry?.packageUserAgent?.();
  if (ua === undefined) return undefined;
  const slash = ua.lastIndexOf("/");
  return slash >= 0 && slash + 1 < ua.length ? ua.slice(slash + 1) : undefined;
}
const PARENT_SESSION_STATE_KEY = "eve.runtime.parentSession";
const CHANNEL_INSTRUMENTATION_STATE_KEY = "eve.runtime.channelInstrumentation";
const PersistedCallbackBaseUrlKey = new ContextKey<string>(CALLBACK_BASE_URL_STATE_KEY);
const PersistedSandboxStateKey = new ContextKey<SandboxState | null>("eve.runtime.sandboxState");
const PersistedEffectLineKey = new ContextKey<number>("eve.runtime.effectLineSeq");
const PersistedToolStubStateKey = new ContextKey<Readonly<Record<string, StubPlaybackSnapshot>>>(
  "eve.runtime.toolStubState",
);
const SandboxIdleDeadlineKey = new ContextKey<number>("eve.runtime.sandboxIdleDeadline");
const IDLE_STOP_TIMEOUT_MS = 120_000;
const MAX_TRACKED_ENTRIES = 2048;
const lifecycleLog = createLogger("hosts.runtime.step-lifecycle");

export function readPersistedCallbackBaseUrl(
  state: SessionStateMap | undefined,
): string | undefined {
  const value = state?.[CALLBACK_BASE_URL_STATE_KEY];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readPersistedParentSession(state: SessionStateMap | undefined): SessionParent | undefined {
  const value = state?.[PARENT_SESSION_STATE_KEY];
  return value !== null && typeof value === "object" && "sessionId" in value
    ? (value as SessionParent)
    : undefined;
}

function readPersistedChannelMetadata(
  state: SessionStateMap | undefined,
): ChannelInstrumentationProjection | undefined {
  const value = state?.[CHANNEL_INSTRUMENTATION_STATE_KEY];
  return value !== null && typeof value === "object" && "kind" in value
    ? (value as ChannelInstrumentationProjection)
    : undefined;
}

export interface RuntimeScheduleContext {
  readonly definition: string;
  readonly instance?: string;
  readonly occurrenceId?: string;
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
  readonly persistChannelState?: (sessionId: string, state: Record<string, unknown>) => void;
  readonly resolveChannelAdapter?: (
    sessionId: string,
    options?: { readonly startingNewTurn?: boolean },
  ) => Promise<ChannelAdapter | undefined> | ChannelAdapter | undefined;
  readonly resolveChannelRuntime?: () => Runtime | undefined;
  readonly sandbox?: {
    readonly nodeId: string;
    readonly resolve: () => Promise<AgentSandbox | undefined>;
  };
  readonly schedule?:
    | RuntimeScheduleContext
    | ((sessionId: string | undefined) => RuntimeScheduleContext | undefined);
  readonly toolStubHost?: ToolStubHost;
  readonly toolStubs?: StubScope | ((sessionId: string | undefined) => StubScope | undefined);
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

export interface PrewarmSandboxInput {
  readonly auth: SessionAuthContext | null;
  readonly fallbackSandbox?: () => Promise<AgentSandbox | undefined>;
  readonly isSessionIdle: () => Promise<boolean> | boolean;
  readonly isSessionLive: () => Promise<boolean> | boolean;
  readonly nodeId?: string;
  readonly sessionId: string;
}

export interface RuntimeStepLifecycle {
  readonly port: StepLifecyclePort;
  bindNode(resources: InlineNodeResources): StepLifecyclePort;
  enqueueActiveStepData(sessionId: string, data: DeferredCustomDataPayload): boolean;
  markWorkflowRunActivity(sessionId: string): void;
  prewarmSandbox(input: PrewarmSandboxInput): Promise<void>;
  setCallbackBaseUrl(baseUrl: string, sessionId?: string): void;
  setChannelMetadata(
    metadata: ChannelInstrumentationProjection | undefined,
    sessionId?: string,
  ): void;
  setParentSession(parent: SessionParent | undefined, sessionId?: string): void;
  setScheduleContext(schedule: RuntimeScheduleContext | undefined, sessionId?: string): void;
  setToolStubs(stubs: StubScope | undefined, sessionId?: string): void;
  close(): Promise<void>;
}

function defaultEnvCallbackBaseUrl(): string | undefined {
  const configured = process.env.EVE_CALLBACK_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const productionUrl = resolveVercelProductionCallbackBaseUrl();
  if (productionUrl !== null) return resolveWorkflowCallbackBaseUrl(productionUrl);
  const localUrl = process.env.WORKFLOW_LOCAL_BASE_URL?.trim();
  if (localUrl) return resolveWorkflowCallbackBaseUrl(localUrl);
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    return resolveWorkflowCallbackBaseUrl(
      `https://${vercelUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`,
    );
  }
  const port = process.env.PORT?.trim() || process.env.NITRO_PORT?.trim();
  if (port && /^\d+$/.test(port)) {
    return resolveWorkflowCallbackBaseUrl(`http://127.0.0.1:${port}`);
  }
  return undefined;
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

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_TRACKED_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function addBoundedSet(set: Set<string>, value: string): void {
  if (set.size >= MAX_TRACKED_ENTRIES && !set.has(value)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function createInlineToolChannelTo(input: {
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly delegated: boolean;
  readonly resolveRuntime?: () => Runtime | undefined;
}): CrossChannelToFn {
  return (channel, target) => {
    if (input.delegated) {
      throw new Error(
        "ctx.to() isn't available in a delegated session (a subagent, a root copy, or a remote " +
          "agent call): a session it started would outlive the delegation and act for the caller. " +
          "Return the result to the caller, and send from a tool on the root agent.",
      );
    }
    return {
      async send(message, sendOptions) {
        const runtime = input.resolveRuntime?.() ?? activeSessionRuntime();
        const to = createCrossChannelToFn(runtime, toCrossChannelTargets(input.channels));
        return await contextStorage.run(new ContextContainer(), () =>
          to(channel, target).send(message, sendOptions),
        );
      },
    };
  };
}

export function createRuntimeStepLifecycle(
  options: RuntimeStepLifecycleOptions = {},
): RuntimeStepLifecycle {
  const trackedSandboxes = new Map<string, TrackedSandboxSession>();
  const idleSandboxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingIdleStops = new Map<string, Promise<void>>();
  const activeToolStubServers = new Map<
    string,
    { readonly sessionId: string; readonly stop: () => void }
  >();
  const activeStepContexts = new Map<string, ContextContainer>();
  const activeSteps = new Map<string, number>();
  const boundNodeResources = new Map<string, InlineNodeResources>();
  const idleStoppedSessions = new Set<string>();
  const prewarmedSandboxStates = new Map<string, SandboxState>();
  const sessionSandboxCommitted = new Set<string>();
  const sessionCallbackBaseUrls = new Map<string, string>();
  const sessionChannelMetadata = new Map<string, ChannelInstrumentationProjection | null>();
  const sessionParents = new Map<string, SessionParent | null>();
  const sessionSchedules = new Map<string, RuntimeScheduleContext | null>();
  const sessionToolStubs = new Map<string, StubScope | null>();
  const sessionWorkflowRunActivity = new Set<string>();
  const explicitBaseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "") || undefined;
  let primaryNodeResources: InlineNodeResources | undefined;
  let closed = false;

  const runStopIdle = (
    sessionId: string | undefined,
    stopIdle: (opts: { readonly signal: AbortSignal }) => Promise<void>,
    message: string,
  ): Promise<void> => {
    const invoke = () => stopIdleSafe(stopIdle, sessionId, message);
    if (sessionId === undefined) return invoke();
    const previous = pendingIdleStops.get(sessionId);
    const chained = (previous === undefined ? invoke() : previous.then(invoke, invoke)).finally(
      () => {
        if (pendingIdleStops.get(sessionId) === chained) pendingIdleStops.delete(sessionId);
      },
    );
    setBounded(pendingIdleStops, sessionId, chained);
    return chained;
  };

  const ensureToolStubServer = (scope: StubScope, sessionId: string): void => {
    const host = options.toolStubHost;
    if (host === undefined || activeToolStubServers.has(scope.token)) return;
    if (activeToolStubServers.size >= MAX_TRACKED_ENTRIES) {
      const oldestKey = activeToolStubServers.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = activeToolStubServers.get(oldestKey);
        activeToolStubServers.delete(oldestKey);
        oldest?.stop();
      }
    }
    const deferred = Promise.withResolvers<void>();
    const stop = () => deferred.resolve();
    const entry = { sessionId, stop };
    activeToolStubServers.set(scope.token, entry);
    void host
      .serve(scope, sessionId, () => deferred.promise)
      .catch(() => undefined)
      .finally(() => {
        if (activeToolStubServers.get(scope.token) === entry) {
          activeToolStubServers.delete(scope.token);
        }
      });
  };

  const stopSessionToolStubs = (sessionId: string | undefined): void => {
    if (sessionId === undefined) return;
    for (const [token, entry] of activeToolStubServers.entries()) {
      if (entry.sessionId === sessionId) {
        activeToolStubServers.delete(token);
        entry.stop();
      }
    }
  };

  const clearIdleTimer = (key: string | undefined) => {
    if (key === undefined) return;
    const existing = idleSandboxTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleSandboxTimers.delete(key);
    }
  };

  const clearSessionIdleTimers = (sessionId: string | undefined) => {
    if (sessionId === undefined) return;
    const suffix = `\0${sessionId}`;
    for (const key of idleSandboxTimers.keys()) {
      if (key.endsWith(suffix)) clearIdleTimer(key);
    }
  };

  const rememberTrackedSandbox = (
    ownerNodeId: string,
    provider: SandboxProviderRuntime,
    sessionId: string,
  ): string => {
    const key = `${ownerNodeId}\0${sessionId}`;
    trackedSandboxes.delete(key);
    trackedSandboxes.set(key, { ownerNodeId, provider, sessionId });
    if (trackedSandboxes.size > MAX_TRACKED_ENTRIES) {
      const oldest = trackedSandboxes.keys().next().value;
      if (oldest && oldest !== key) {
        clearIdleTimer(oldest);
        trackedSandboxes.delete(oldest);
      }
    }
    return key;
  };

  const openStepBody = async (
    {
      abortSignal,
      ctx,
      harness,
      input,
      now,
      session,
    }: Parameters<NonNullable<StepLifecyclePort["openStep"]>>[0],
    resources: InlineNodeResources | undefined,
    releaseActiveStep: () => void,
  ): Promise<StepLifecycleScope> => {
    const stepNow = now ?? (() => Date.now());
    if (ctx.has(InitialHistoryKey)) {
      ctx.delete(InitialHistoryKey);
    }
    const deletedUserStateKeys = ctx.get(DeletedUserStateKeysKey);
    if (deletedUserStateKeys !== undefined) {
      ctx.delete(DeletedUserStateKeysKey);
      for (const keyName of deletedUserStateKeys) {
        const key = resolveKey(keyName);
        if (key !== undefined) ctx.delete(key);
      }
    }
    const activeSessionId = ctx.get(SessionIdKey);
    if (activeSessionId !== undefined && ctx.get(SessionInboxKey) === undefined) {
      ctx.setVirtualContext(SessionInboxKey, { sessionId: activeSessionId });
    }
    const channelMetadata =
      ctx.get(ChannelInstrumentationKey) ??
      readPersistedChannelMetadata(session.state) ??
      (activeSessionId !== undefined
        ? (sessionChannelMetadata.get(activeSessionId) ?? undefined)
        : undefined);
    ctx.set(ChannelInstrumentationKey, channelMetadata ?? { kind: "runtime", metadata: {} });
    const persistedCallbackBaseUrl =
      ctx.get(PersistedCallbackBaseUrlKey) ??
      readPersistedCallbackBaseUrl(session.state) ??
      ctx.get(CallbackBaseUrlKey);
    const callbackBaseUrl =
      explicitBaseUrl ??
      defaultEnvCallbackBaseUrl() ??
      (activeSessionId !== undefined ? sessionCallbackBaseUrls.get(activeSessionId) : undefined) ??
      persistedCallbackBaseUrl;
    if (callbackBaseUrl !== undefined) {
      ctx.set(CallbackBaseUrlKey, callbackBaseUrl);
      ctx.set(PersistedCallbackBaseUrlKey, callbackBaseUrl);
    }
    const parentSession =
      ctx.get(ParentSessionKey) ??
      readPersistedParentSession(session.state) ??
      (activeSessionId !== undefined
        ? (sessionParents.get(activeSessionId) ?? undefined)
        : undefined);
    if (parentSession !== undefined) {
      ctx.set(ParentSessionKey, parentSession);
    }

    const sessionScheduleOverride =
      activeSessionId !== undefined ? sessionSchedules.get(activeSessionId) : undefined;
    const configuredSchedule =
      typeof options.schedule === "function" ? options.schedule(activeSessionId) : options.schedule;
    if (sessionScheduleOverride === null) {
      ctx.delete(ScheduleIdKey);
      ctx.delete(ScheduleInstanceKey);
      ctx.delete(OccurrenceIdKey);
    } else {
      const resolvedSchedule: RuntimeScheduleContext | undefined =
        sessionScheduleOverride ?? configuredSchedule;
      if (resolvedSchedule !== undefined) {
        ctx.set(ScheduleIdKey, resolvedSchedule.definition);
        if (resolvedSchedule.instance !== undefined) {
          ctx.set(ScheduleInstanceKey, resolvedSchedule.instance);
        } else {
          ctx.delete(ScheduleInstanceKey);
        }
        if (resolvedSchedule.occurrenceId !== undefined) {
          ctx.set(OccurrenceIdKey, resolvedSchedule.occurrenceId);
        } else {
          ctx.delete(OccurrenceIdKey);
        }
      }
    }

    const sessionStubsOverride =
      activeSessionId !== undefined ? sessionToolStubs.get(activeSessionId) : undefined;
    if (sessionStubsOverride === null) {
      ctx.delete(ToolStubsKey);
    } else {
      const configuredStubs =
        typeof options.toolStubs === "function"
          ? options.toolStubs(activeSessionId)
          : options.toolStubs;
      const resolvedStubs = sessionStubsOverride ?? configuredStubs ?? ctx.get(ToolStubsKey);
      if (resolvedStubs !== undefined) {
        if (ctx.get(ToolStubsKey) !== resolvedStubs) {
          ctx.set(ToolStubsKey, resolvedStubs);
        }
        if (ctx.get(ToolStubPlaybackKey) === undefined) {
          const stubOwnerSessionId = resolvedStubs.rootSessionId ?? activeSessionId ?? "";
          if (options.toolStubHost !== undefined) {
            ensureToolStubServer(resolvedStubs, stubOwnerSessionId);
            ctx.setVirtualContext(
              ToolStubPlaybackKey,
              toolStubPlayback(options.toolStubHost, resolvedStubs),
            );
          } else {
            if (
              stubOwnerSessionId.length > 0 &&
              getInProcessToolStubSession(stubOwnerSessionId) === undefined
            ) {
              openInProcessToolStubSession(stubOwnerSessionId);
            }
            const playback = new StubPlayback(
              resolvedStubs.rules,
              ctx.get(PersistedToolStubStateKey)?.[resolvedStubs.token],
            );
            const savePlayback = () => {
              ctx.set(PersistedToolStubStateKey, {
                ...ctx.get(PersistedToolStubStateKey),
                [resolvedStubs.token]: playback.snapshot(),
              });
            };
            ctx.setVirtualContext(ToolStubPlaybackKey, {
              async call(call) {
                const result = playback.call(call);
                savePlayback();
                if (stubOwnerSessionId.length > 0) {
                  const state = getInProcessToolStubSession(stubOwnerSessionId);
                  if (result.kind === "stub") state?.matched.add(result.ruleId);
                  else if (
                    result.kind === "error" &&
                    state !== undefined &&
                    state.failure === undefined
                  ) {
                    state.failure = result.error;
                  }
                }
                return result;
              },
              async fail(callId, error) {
                const result = playback.fail(callId, error);
                savePlayback();
                if (result.kind === "error" && stubOwnerSessionId.length > 0) {
                  const state = getInProcessToolStubSession(stubOwnerSessionId);
                  if (state !== undefined && state.failure === undefined) state.failure = error;
                }
              },
            });
          }
        }
        if (ctx.get(TaskOutputObserverKey) === undefined) {
          ctx.setVirtualContext(TaskOutputObserverKey, observeToolOutput);
        }
      }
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

    if (activeSessionId !== undefined) {
      const stopping = pendingIdleStops.get(activeSessionId);
      if (stopping !== undefined) await stopping;
    }

    const persistedSandbox =
      ctx.get(PersistedSandboxStateKey) ??
      (activeSessionId !== undefined ? prewarmedSandboxStates.get(activeSessionId) : undefined);
    let hydratedSession =
      session.sandboxState !== undefined || persistedSandbox == null
        ? session
        : { ...session, sandboxState: persistedSandbox };
    if (
      activeSessionId !== undefined &&
      idleStoppedSessions.delete(activeSessionId) &&
      hydratedSession.sandboxState?.running !== undefined
    ) {
      const cleared = clearSandboxRunning(hydratedSession.sandboxState);
      ctx.set(PersistedSandboxStateKey, cleared ?? null);
      ctx.delete(SandboxIdleDeadlineKey);
      hydratedSession = { ...hydratedSession, sandboxState: cleared };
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

    const syncChannelInstrumentation = (adapter: ChannelAdapter): void => {
      const existing = ctx.get(ChannelInstrumentationKey);
      const projection = buildChannelInstrumentationProjection({
        adapter,
        existingKind: existing?.kind,
      });
      ctx.set(ChannelInstrumentationKey, {
        ...projection,
        metadata:
          adapter.instrumentation?.metadata === undefined && existing !== undefined
            ? existing.metadata
            : projection.metadata,
      });
    };

    const startingNewTurn =
      stepInput !== undefined && isBetweenTurns(storedProjection(hydratedSession.state));
    const resolvedChannelAdapter =
      activeSessionId !== undefined && options.resolveChannelAdapter !== undefined
        ? await options.resolveChannelAdapter(activeSessionId, { startingNewTurn })
        : undefined;
    if (resolvedChannelAdapter !== undefined) {
      ctx.setVirtualContext(ChannelKey, resolvedChannelAdapter);
      syncChannelInstrumentation(resolvedChannelAdapter);
    }

    if (ctx.get(ToolChannelKey) === undefined) {
      const nodeChannels = resources?.channels;
      if (nodeChannels !== undefined && nodeChannels.length > 0) {
        const delegated =
          ctx.get(ParentSessionKey) !== undefined ||
          (activeSessionId !== undefined && activeSessionId.includes(SUBAGENT_SESSION_MARKER));
        const to: CrossChannelToFn = createInlineToolChannelTo({
          channels: nodeChannels,
          delegated,
          resolveRuntime: options.resolveChannelRuntime,
        });
        const initialChannelStateJson =
          resolvedChannelAdapter?.state !== undefined
            ? new Map<string, string | undefined>(
                Object.entries(resolvedChannelAdapter.state).map(([k, v]) => [
                  k,
                  JSON.stringify(v),
                ]),
              )
            : undefined;
        const liveStateHandle: LiveChannelStateHandle | undefined =
          resolvedChannelAdapter !== undefined && activeSessionId !== undefined
            ? {
                getState: () => resolvedChannelAdapter.state,
                persist: () => {
                  if (resolvedChannelAdapter.state !== undefined) {
                    const patch: Record<string, unknown> = {};
                    for (const [key, value] of Object.entries(resolvedChannelAdapter.state)) {
                      const serialized = JSON.stringify(value);
                      if (initialChannelStateJson?.get(key) !== serialized) {
                        patch[key] = value;
                        initialChannelStateJson?.set(key, serialized);
                      }
                    }
                    if (Object.keys(patch).length > 0) {
                      options.persistChannelState?.(activeSessionId, patch);
                    }
                    syncChannelInstrumentation(resolvedChannelAdapter);
                  }
                },
              }
            : undefined;
        ctx.setVirtualContext(ToolChannelKey, {
          get channel() {
            const base = channelOf(ctx);
            return liveStateHandle === undefined
              ? base
              : withLiveChannelState(base, liveStateHandle);
          },
          to,
        });
      }
    }

    const sandboxSource =
      options.sandbox !== undefined
        ? { nodeId: options.sandbox.nodeId, sandbox: options.sandbox.resolve }
        : resources?.sandbox
          ? { nodeId: resources.nodeId, sandbox: resources.sandbox }
          : undefined;
    const sandboxCreated = await createStepSandboxAccess(ctx, hydratedSession, sandboxSource);
    const ensuredSandbox = sandboxCreated?.value;
    let trackedSandboxKey: string | undefined;
    if (sandboxCreated) {
      ctx.setVirtualContext(SandboxKey, sandboxCreated.value);
      const owner = owningSandboxDefinition(sandboxCreated.sandbox.registry.sandbox);
      if (owner?.kind === "independent") {
        const ownerNodeId = sandboxCreated.nodeId;
        const sessionId = ctx.require(SessionIdKey);
        trackedSandboxKey = rememberTrackedSandbox(
          ownerNodeId,
          getSandboxEnvironmentRuntime(owner.environment),
          sessionId,
        );
        clearIdleTimer(trackedSandboxKey);
      }
    }

    let computedIdleWakeAt: number | undefined;
    let stoppedIdleInStep = false;
    const stopSandboxIdleNow = async (target: typeof hydratedSession) => {
      if (!ensuredSandbox) return target;
      await runStopIdle(
        activeSessionId,
        (opts) => ensuredSandbox.stopIdle(opts),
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

    const envRevision = globalThis.process?.env?.VERCEL_DEPLOYMENT_ID;
    const coldDefinitions = globalThis.process?.env?.EVE_DEFINITIONS_COLD === "1";
    await restoreStack(ctx, {
      abortSignal,
      conversation: hydratedSession.history,
      harness,
      restoreLive: coldDefinitions,
      ...(envRevision !== undefined && envRevision.length > 0 && { revision: envRevision }),
    });
    await installStack(ctx, harness);

    const agentIdentity = ctx.get(AgentIdentityKey);
    if (activeSessionId !== undefined) {
      setBounded(activeStepContexts, activeSessionId, ctx);
    }
    const sessionInstrumentation =
      activeSessionId !== undefined
        ? bindSessionInstrumentation({
            agentName: agentIdentity?.id ?? "agent",
            ctx,
            rootSessionId: hydratedSession.rootSessionId ?? activeSessionId,
            sessionId: activeSessionId,
          })
        : undefined;
    const baseInstrumentation = sessionInstrumentation?.prepareExecution();

    const syncSandboxState = async () => {
      if (sandboxCreated) {
        ctx.set(PersistedSandboxStateKey, await sandboxCreated.value.captureState());
      }
    };

    return definedFields<StepLifecycleScope>({
      checkpoint: syncSandboxState,
      instrumentation: baseInstrumentation,
      wrapHandleEvent:
        sessionInstrumentation !== undefined
          ? (handleEvent) =>
              sessionInstrumentation.createHandleEvent({ handleEvent }) ?? handleEvent
          : undefined,
      async commit(nextSession) {
        dropClosedSignInResults(ctx);
        let committed = nextSession;
        if (sandboxCreated && sandboxProvider.commit) {
          committed = await sandboxProvider.commit(sandboxCreated.value, committed);
          if (stoppedIdleInStep) {
            committed = {
              ...committed,
              sandboxState: clearSandboxRunning(committed.sandboxState),
            };
          }
          ctx.set(PersistedSandboxStateKey, committed.sandboxState ?? null);
        }
        if (activeSessionId !== undefined && prewarmedSandboxStates.has(activeSessionId)) {
          const prewarmed = prewarmedSandboxStates.get(activeSessionId);
          prewarmedSandboxStates.delete(activeSessionId);
          if (
            prewarmed !== undefined &&
            committed.sandboxState?.session == null &&
            committed.sandboxState?.running === undefined
          ) {
            committed = { ...committed, sandboxState: prewarmed };
            ctx.set(PersistedSandboxStateKey, prewarmed);
          }
        }
        if (
          activeSessionId !== undefined &&
          (committed.sandboxState?.session != null ||
            committed.sandboxState?.running !== undefined ||
            stoppedIdleInStep)
        ) {
          addBoundedSet(sessionSandboxCommitted, activeSessionId);
        }
        if (ensuredSandbox) {
          if (
            activeSessionId !== undefined &&
            sessionWorkflowRunActivity.delete(activeSessionId) &&
            ensuredSandbox.idleTimeoutMs !== undefined
          ) {
            committed = markSandboxRunning(committed, ensuredSandbox.idleTimeoutMs);
            ctx.set(PersistedSandboxStateKey, committed.sandboxState ?? null);
            addBoundedSet(sessionSandboxCommitted, activeSessionId);
          }
          const proj = currentProjection(ctx);
          const idleTimeoutMs = ensuredSandbox.idleTimeoutMs;
          const latestTurnId = latestTurnIdOf(proj);
          const hasHookContinuation =
            latestTurnId !== undefined &&
            readDefinitionsState(ctx).continuation?.turnId === latestTurnId;
          const isIdle = activeTurnIdOf(proj) === undefined && !hasHookContinuation;
          if (
            proj.view.session.status === "ended" ||
            !committed.sandboxState?.running ||
            idleTimeoutMs === undefined ||
            !isIdle
          ) {
            clearIdleTimer(trackedSandboxKey);
            ctx.delete(SandboxIdleDeadlineKey);
            computedIdleWakeAt = undefined;
          } else if (idleTimeoutMs <= 0) {
            clearIdleTimer(trackedSandboxKey);
            committed = await stopSandboxIdleNow(committed);
            computedIdleWakeAt = undefined;
          } else {
            const deadline = stepNow() + idleTimeoutMs;
            computedIdleWakeAt = deadline;
            ctx.set(SandboxIdleDeadlineKey, deadline);
            if (trackedSandboxKey !== undefined) {
              const key = trackedSandboxKey;
              clearIdleTimer(key);
              const timer = setTimeout(() => {
                idleSandboxTimers.delete(key);
                if (activeSessionId !== undefined) {
                  addBoundedSet(idleStoppedSessions, activeSessionId);
                }
                void runStopIdle(
                  activeSessionId,
                  (opts) => ensuredSandbox.stopIdle(opts),
                  "failed to stop an idle inline sandbox on timer; provider timeout still applies",
                );
              }, idleTimeoutMs);
              timer.unref?.();
              idleSandboxTimers.set(key, timer);
            }
          }
        }
        const stateUpdates: Record<string, unknown> = {};
        if (
          callbackBaseUrl !== undefined &&
          readPersistedCallbackBaseUrl(committed.state) !== callbackBaseUrl
        ) {
          stateUpdates[CALLBACK_BASE_URL_STATE_KEY] = callbackBaseUrl;
        }
        if (
          parentSession !== undefined &&
          readPersistedParentSession(committed.state) === undefined
        ) {
          stateUpdates[PARENT_SESSION_STATE_KEY] = parentSession;
        }
        if (
          channelMetadata !== undefined &&
          (channelMetadata.kind !== "runtime" ||
            Object.keys(channelMetadata.metadata).length > 0) &&
          readPersistedChannelMetadata(committed.state) === undefined
        ) {
          stateUpdates[CHANNEL_INSTRUMENTATION_STATE_KEY] = channelMetadata;
        }
        if (Object.keys(stateUpdates).length > 0) {
          committed = { ...committed, state: { ...committed.state, ...stateUpdates } };
        }
        return committed;
      },
      async dispose(disposeOptions) {
        try {
          if (activeSessionId !== undefined && activeStepContexts.get(activeSessionId) === ctx) {
            activeStepContexts.delete(activeSessionId);
          }
          if (disposeOptions?.keepLive !== true && activeSessionId !== undefined) {
            forgetSessionLive(activeSessionId);
          }
          await sessionInstrumentation?.flush().catch(() => undefined);
          if (sandboxCreated) await sandboxProvider.dispose?.(sandboxCreated.value);
          if (connectionRegistry) await connectionProvider.dispose?.(connectionRegistry);
        } finally {
          releaseActiveStep();
        }
      },
      idleWakeAt: () => computedIdleWakeAt,
      async onEnd(reason) {
        if (activeSessionId !== undefined) {
          clearSessionIdleTimers(activeSessionId);
          stopSessionToolStubs(activeSessionId);
          idleStoppedSessions.delete(activeSessionId);
          prewarmedSandboxStates.delete(activeSessionId);
          sessionSandboxCommitted.delete(activeSessionId);
          sessionCallbackBaseUrls.delete(activeSessionId);
          sessionChannelMetadata.delete(activeSessionId);
          sessionParents.delete(activeSessionId);
          sessionSchedules.delete(activeSessionId);
          sessionToolStubs.delete(activeSessionId);
          sessionWorkflowRunActivity.delete(activeSessionId);
        }
        const runTerminalCleanup = async () => {
          try {
            await ctx.get(SandboxTerminalCleanupKey)?.(
              reason === "failed" ? "failed" : "completed",
            );
          } catch (error) {
            lifecycleLog.warn("failed to clean up terminal session sandbox", {
              error,
              reason,
              sessionId: activeSessionId,
            });
          }
        };
        if (!sandboxCreated) {
          await runTerminalCleanup();
          return;
        }
        try {
          const current = await sandboxCreated.value.captureState();
          if (current.session !== null && isRetiredSandboxSessionState(current.session)) return;
          await runTerminalCleanup();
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

  const openStepWith = async (
    stepArgs: Parameters<NonNullable<StepLifecyclePort["openStep"]>>[0],
    resources?: InlineNodeResources,
  ): Promise<StepLifecycleScope> => {
    const activeSessionId = stepArgs.ctx.get(SessionIdKey);
    let stepReleased = false;
    const releaseActiveStep = () => {
      if (stepReleased || activeSessionId === undefined) return;
      stepReleased = true;
      const remaining = (activeSteps.get(activeSessionId) ?? 1) - 1;
      if (remaining <= 0) activeSteps.delete(activeSessionId);
      else activeSteps.set(activeSessionId, remaining);
    };
    if (activeSessionId !== undefined) {
      clearSessionIdleTimers(activeSessionId);
      activeSteps.set(activeSessionId, (activeSteps.get(activeSessionId) ?? 0) + 1);
    }
    try {
      return await openStepBody(stepArgs, resources, releaseActiveStep);
    } catch (error) {
      releaseActiveStep();
      throw error;
    }
  };

  const prewarmSandbox = async (input: PrewarmSandboxInput): Promise<void> => {
    const isPrewarmObsolete = () => closed || sessionSandboxCommitted.has(input.sessionId);
    const canStopIdlePrewarm = () =>
      !isPrewarmObsolete() && (activeSteps.get(input.sessionId) ?? 0) === 0;
    const isStillIdleForPrewarm = async () =>
      canStopIdlePrewarm() && (await input.isSessionIdle()) && canStopIdlePrewarm();
    if (isPrewarmObsolete()) return;
    const bound =
      (input.nodeId !== undefined ? boundNodeResources.get(input.nodeId) : undefined) ??
      primaryNodeResources;
    const sandboxSource =
      options.sandbox !== undefined
        ? { nodeId: options.sandbox.nodeId, sandbox: options.sandbox.resolve }
        : bound?.sandbox !== undefined
          ? { nodeId: bound.nodeId, sandbox: bound.sandbox }
          : input.fallbackSandbox !== undefined
            ? { nodeId: input.nodeId, sandbox: input.fallbackSandbox }
            : undefined;
    if (sandboxSource === undefined) return;
    const stopping = pendingIdleStops.get(input.sessionId);
    if (stopping !== undefined) await stopping;
    if (isPrewarmObsolete()) return;
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, input.sessionId);
    ctx.set(AuthKey, input.auth);
    const existingState = prewarmedSandboxStates.get(input.sessionId);
    const baseSession = {
      compaction: {},
      continuationToken: `actor:${input.sessionId}`,
      ...(existingState !== undefined && { sandboxState: existingState }),
      sessionId: input.sessionId,
      state: {},
    };
    ctx.setVirtualContext(SessionKey, sessionProvider.create(ctx, baseSession).value);
    const resolvedChannel = await options.resolveChannelAdapter?.(input.sessionId);
    if (resolvedChannel !== undefined) {
      ctx.setVirtualContext(ChannelKey, resolvedChannel);
    }
    if (isPrewarmObsolete()) return;
    await contextStorage.run(ctx, async () => {
      const created = await createStepSandboxAccess(ctx, baseSession, sandboxSource);
      if (created === undefined) return;
      ctx.setVirtualContext(SandboxKey, created.value);
      let released = false;
      try {
        startSessionPrewarmers(ctx, "session");
        await created.value.settle();
        if (created.value.wasTouched?.() !== true) return;
        const state = await created.value.captureState();
        await created.value.release().catch(() => undefined);
        released = true;
        const endIfFresh = async () => {
          if (existingState === undefined) {
            await created.value.end("completed").catch(() => undefined);
          }
        };
        if (closed) {
          await endIfFresh();
          return;
        }
        if (!(await input.isSessionLive())) {
          await created.value.end("completed").catch(() => undefined);
          return;
        }
        if (isPrewarmObsolete()) {
          await endIfFresh();
          return;
        }
        setBounded(prewarmedSandboxStates, input.sessionId, state);
        const owner = owningSandboxDefinition(created.sandbox.registry.sandbox);
        if (owner?.kind !== "independent") return;
        const key = rememberTrackedSandbox(
          created.nodeId,
          getSandboxEnvironmentRuntime(owner.environment),
          input.sessionId,
        );
        const idleTimeoutMs = created.value.idleTimeoutMs;
        if (!state.running || idleTimeoutMs === undefined || idleTimeoutMs <= 0) return;
        if (!(await isStillIdleForPrewarm())) return;
        clearIdleTimer(key);
        const timer = setTimeout(() => {
          idleSandboxTimers.delete(key);
          void contextStorage.run(ctx, async () => {
            if (!(await isStillIdleForPrewarm())) return;
            const current = prewarmedSandboxStates.get(input.sessionId);
            if (current !== undefined) {
              const cleared = clearSandboxRunning(current);
              if (cleared !== undefined)
                setBounded(prewarmedSandboxStates, input.sessionId, cleared);
            }
            addBoundedSet(idleStoppedSessions, input.sessionId);
            await runStopIdle(
              input.sessionId,
              (opts) => created.value.stopIdle(opts),
              "failed to stop a prewarmed idle sandbox on timer; provider timeout still applies",
            );
          });
        }, idleTimeoutMs);
        timer.unref?.();
        idleSandboxTimers.set(key, timer);
      } finally {
        if (!released) {
          await created.value.release().catch(() => undefined);
        }
      }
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
    if (!progress && events.some((event) => event.type === "session.started")) {
      const deferred = ctx.get(DeferredPrewarmDataKey);
      if (deferred !== undefined && deferred.length > 0) {
        ctx.delete(DeferredPrewarmDataKey);
        const pending = ctx.get(PendingDataPublicationsKey) ?? [];
        pending.push(...deferred.map((data) => ({ data })));
        ctx.setVirtualContext(PendingDataPublicationsKey, pending);
      }
    }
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
    if (
      !progress &&
      !abortSignal?.aborted &&
      events.some((event) => event.type === "turn.started")
    ) {
      const liveScope = ctx.get(LiveStepScopeKey);
      if (liveScope?.runtime.config.checkpoint !== undefined) {
        const current = liveScope.store.session();
        await liveScope.runtime.config.checkpoint({
          ...current,
          history: [...(history as typeof current.history)],
        });
      }
    }
  };

  const bindNode = (resources?: InlineNodeResources): StepLifecyclePort => {
    if (resources !== undefined) {
      if (resources.nodeId !== undefined) boundNodeResources.set(resources.nodeId, resources);
      if (primaryNodeResources === undefined && resources.sandbox !== undefined) {
        primaryNodeResources = resources;
      }
    }
    return {
      onPublish,
      openStep: (stepArgs) => openStepWith(stepArgs, resources),
    };
  };

  return {
    bindNode,
    async close() {
      closed = true;
      for (const timer of idleSandboxTimers.values()) clearTimeout(timer);
      idleSandboxTimers.clear();
      pendingIdleStops.clear();
      for (const entry of activeToolStubServers.values()) entry.stop();
      activeToolStubServers.clear();
      activeStepContexts.clear();
      activeSteps.clear();
      idleStoppedSessions.clear();
      prewarmedSandboxStates.clear();
      sessionSandboxCommitted.clear();
      for (const entry of trackedSandboxes.values()) sandboxConnectionPool.discardSession(entry);
      trackedSandboxes.clear();
      sessionCallbackBaseUrls.clear();
      sessionChannelMetadata.clear();
      sessionParents.clear();
      sessionSchedules.clear();
      sessionToolStubs.clear();
      sessionWorkflowRunActivity.clear();
    },
    enqueueActiveStepData(sessionId: string, data: DeferredCustomDataPayload) {
      const activeCtx = activeStepContexts.get(sessionId);
      if (activeCtx === undefined) return false;
      const pending = activeCtx.get(PendingDataPublicationsKey) ?? [];
      pending.push({ data });
      activeCtx.setVirtualContext(PendingDataPublicationsKey, pending);
      return true;
    },
    markWorkflowRunActivity(sessionId: string) {
      addBoundedSet(sessionWorkflowRunActivity, sessionId);
    },
    port: bindNode(),
    prewarmSandbox,
    setCallbackBaseUrl(baseUrl: string, sessionId?: string) {
      if (!sessionId) return;
      const normalized = baseUrl.trim().replace(/\/+$/, "");
      if (!normalized) return;
      setBounded(sessionCallbackBaseUrls, sessionId, normalized);
    },
    setChannelMetadata(metadata: ChannelInstrumentationProjection | undefined, sessionId?: string) {
      if (!sessionId) return;
      setBounded(sessionChannelMetadata, sessionId, metadata ?? null);
    },
    setParentSession(parent: SessionParent | undefined, sessionId?: string) {
      if (!sessionId) return;
      setBounded(sessionParents, sessionId, parent ?? null);
    },
    setScheduleContext(schedule: RuntimeScheduleContext | undefined, sessionId?: string) {
      if (!sessionId) return;
      setBounded(sessionSchedules, sessionId, schedule ?? null);
    },
    setToolStubs(stubs: StubScope | undefined, sessionId?: string) {
      if (!sessionId) return;
      setBounded(sessionToolStubs, sessionId, stubs ?? null);
    },
  };
}
