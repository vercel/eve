import { parseSessionCallback } from "#channel/session-callback.js";
import type {
  DeliverHookPayload,
  DeliverPayload,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  TurnCaller,
} from "#channel/types.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { coreHost, type StepLifecyclePort } from "#context/core-host.js";
import { SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import {
  ChannelDeliveryKey,
  ContinuationTokenKey,
  ParentSessionKey,
  SessionCallbackKey,
  SessionInboxKey,
  ToolChannelKey,
  ToolStubsKey,
} from "#context/keys.js";
import { restoreStack } from "#definitions/cached-slot.js";
import { channelOf } from "#definitions/frame.js";
import { userPartsOf } from "#execution/attachments/user-parts.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { prepareCoordinationDispatch } from "#execution/coordination-dispatch-shared.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { createDurableSessionState, readDurableSession } from "#execution/durable-session-store.js";
import {
  hasSessionLineStore,
  registerHost,
  registerInProcessRemoteBinding,
  registerInProcessRun,
  registerSessionLineStore,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  type DurableHost,
  type SignInCallbacks,
} from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import { createNodeHarnessTools, createRuntimeModelResolver } from "#execution/node-step.js";
import { commitSessionStep } from "#execution/publish-session-events.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
  readSessionStreamTailInfo,
} from "#execution/session-event-stream.js";
import { isWorkflowMessage } from "#execution/session-inbox/inbox.js";
import { SESSION_MEMBERS_ATTRIBUTE, sessionMembersAttribute } from "#execution/session-members.js";
import {
  handleWorkflowToolRunMessage,
  isAppliedRunMessage,
} from "#execution/session-workflow-tool-run.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { ingestDelivery } from "#execution/session/ingest-delivery.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { renderTaskWaitResult } from "#execution/tasks/render.js";
import {
  answerTaskCancel,
  cancelWorkingTasks,
  sessionTaskWaitResult,
} from "#execution/tasks/session.js";
import { readTaskTable, taskPauseWake } from "#execution/tasks/table.js";
import { toolStubPlayback } from "#execution/tool-stub-host.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunMessageBatch,
} from "#execution/tools/workflow/messages.js";
import { coalesceTurnInputs, createImportedHistoryMessages } from "#harness/messages.js";
import { unchangedBy } from "#harness/session-machine/commit.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import { admitControl } from "#harness/session-machine/deliveries.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type {
  AuthorizationCallbackInput,
  HarnessStepInput,
  HarnessToolMap,
  SubmittedAnswer,
} from "#harness/types.js";
import { isSessionEnded } from "#hosts/fenced/actor-shared.js";
import {
  createFencedActorRuntime,
  type ActorDeliverResult,
  type FencedActorRuntime,
} from "#hosts/fenced/fenced-actor.js";
import { createStoredLineStore, type StoredLineStore } from "#hosts/fenced/session-lines.js";
import {
  ALARM_KEY_PREFIX,
  casSessionRecord,
  createInitialSessionRecord,
  deleteHistoryChunks,
  hydrateHarnessSession,
  joinSessionContext,
  parseSessionRecord,
  saveHistoryChunks,
  sessionStorageKey,
  splitSessionContext,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/inline-agent-layers-loader.js";
import { postSessionCallbackRequest } from "#execution/session-callback-request.js";
import {
  dispatchCoordinationOn,
  publishDispatchedCallsStep,
} from "#hosts/workflow/runtime/coordination-dispatch-step.js";
import {
  applyRunMessagesOn,
  type AppliedRunMessage,
} from "#hosts/workflow/tools/apply-run-messages.js";
import { ANONYMOUS_PRINCIPAL, principalOf } from "#kernel/principal.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { taskToolResult } from "#protocol/task-calls.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import { ensureEveCoreHostRegistered } from "#runtime/register-eve-host.js";
import { loadCompiledSessionAgent } from "#runtime/sessions/compiled-session-agent.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import {
  holdSessionAgent,
  resolveHeldSessionAgent,
  type SessionAgent,
} from "#runtime/sessions/session-agent.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import type { RuntimeActionResult, RuntimeSubagentChildResult } from "#shared/action-types.js";
import { bytesToBase64 } from "#shared/bytes.js";
import { toErrorMessage } from "#shared/errors.js";
import { attachInputText } from "#shared/input-text.js";
import { parseJsonValue } from "#shared/json.js";
import { isHookNotFound, isRunExpired } from "#shared/run-errors.js";
import {
  logicalSessionInboxToken,
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import { createUlid } from "#shared/ulid.js";
import { resolveLocalInitialTurnCaller } from "#subagents/initial-caller.js";
import { createHookMailbox } from "./hook-mailbox.js";
import { createInProcessRuns, type WorkflowFunction } from "./runs.js";
import { createLocalTimers } from "./timers.js";
import { createInProcessToolStubs } from "./tool-stubs.js";

const CONT_KEY_PREFIX = "local:cont:";
const contStorageKey = (token: string) => `${CONT_KEY_PREFIX}${token}`;
const SESSION_CMD_PREFIX = "eve:session:";
const SESSION_CMD_SUFFIX = ":inbox";

const nextMacrotask = (): Promise<void> => new Promise((r) => setImmediate(r));

function extractSessionIdFromCommandToken(token: string): string | undefined {
  if (!token.startsWith(SESSION_CMD_PREFIX) || !token.endsWith(SESSION_CMD_SUFFIX)) {
    return undefined;
  }
  const id = token.slice(SESSION_CMD_PREFIX.length, -SESSION_CMD_SUFFIX.length);
  return id.length > 0 ? id : undefined;
}

export interface LocalRuntimeOptions {
  readonly callbackBaseUrl?: string;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
  readonly storage?: SessionStorage;
}

export interface LocalRuntime extends Runtime {
  settled(sessionId: string): Promise<void>;
  idle(): Promise<void>;
  registerWorkflow(workflowId: string, body: WorkflowFunction): void;
  dispose(): Promise<void>;
}

export const unavailable = (what: string): never => {
  throw new Error(
    `${what} needs a deployment, which an in-process session doesn't have. Run the agent with \`eve dev\` or deploy it.`,
  );
};

export const NO_STEP_RUNTIME = new Proxy({} as Runtime, {
  get: (_t, prop) =>
    prop === "then" ? undefined : async () => unavailable(`Runtime.${String(prop)}`),
});

export const deliverRouted: DurableHost["deliver"] = async (to, payload) => {
  if ("hook" in to) return await resumeRoutedHook(to.hook, payload);
  if ("session" in to)
    return await resumeRoutedSessionInbox(to.session, payload as DeliverHookPayload);
  await resumeRoutedHook(to.signIn, payload).catch((e) => {
    if (!isHookNotFound(e)) throw e;
  });
};

export function createIdleTracker() {
  const waiters = new Set<() => void>();
  let inFlight = 0;
  const working = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    try {
      return await work();
    } finally {
      if ((inFlight -= 1) === 0) {
        for (const resolve of waiters) resolve();
        waiters.clear();
      }
    }
  };
  const idle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3;) {
      if (inFlight > 0) {
        quiet = 0;
        await new Promise<void>((r) => waiters.add(r));
      }
      await nextMacrotask();
      quiet = inFlight === 0 ? quiet + 1 : 0;
    }
  };
  const waitGrace = async (ms: number): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return await Promise.race([
      idle().then(() => true),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), ms))),
    ]).finally(() => clearTimeout(timer));
  };
  return { idle, waitGrace, working };
}

export async function emitOutOfBandData(
  lines: StoredLineStore,
  sessionId: string,
  data: Parameters<typeof buildOutOfBandDataLineBytes>[0],
): Promise<"appended" | "expired" | "unopened"> {
  let tail = -1;
  try {
    tail = await lines.tail(sessionId);
  } catch (error) {
    if (isRunExpired(error)) return "expired";
  }
  if (tail < 0) return "unopened";
  return (await lines.appendActive(sessionId, buildOutOfBandDataLineBytes(data)))
    ? "appended"
    : "expired";
}

export function createSessionStreamReaders(
  adoptStored: (sessionId: string) => Promise<void>,
): Pick<
  Runtime,
  | "getEventStream"
  | "getLineStream"
  | "getStreamTailIndex"
  | "getStreamTailInfo"
  | "readChildBinding"
> {
  return {
    getEventStream: async (id, opts) => {
      await adoptStored(id);
      return opts?.follow === false
        ? readSessionEventHistory(id, opts.startIndex, opts.signal)
        : readSessionEventStream(id, opts?.startIndex, opts?.signal);
    },
    getLineStream: async (id, opts) => {
      await adoptStored(id);
      return opts?.follow === false
        ? readSessionRecordHistory(id, opts.startIndex, opts.tailIndex)
        : readSessionRecords(id, opts?.startIndex);
    },
    getStreamTailIndex: async (id) => (await adoptStored(id), await readSessionStreamTailIndex(id)),
    getStreamTailInfo: async (id) => (await adoptStored(id), await readSessionStreamTailInfo(id)),
    readChildBinding: readRemoteChildBinding,
  };
}

export function createCachedRuntimeFactory<T extends Runtime>(
  buildRuntime: (cfg: SessionRuntimeConfig) => T,
): (child: SessionRuntimeConfig) => T {
  const runtimes = new Map<string, T>();
  const agentRuntimes = new WeakMap<SessionAgent, T>();
  return (child) => {
    if (child.agent !== undefined) {
      if (child.dynamicSubagentAgentConfig || child.agentSessionRuntimeOverrides)
        return buildRuntime(child);
      let runtime = agentRuntimes.get(child.agent);
      if (runtime === undefined) agentRuntimes.set(child.agent, (runtime = buildRuntime(child)));
      return runtime;
    }
    const key = JSON.stringify(child);
    let runtime = runtimes.get(key);
    if (runtime === undefined) runtimes.set(key, (runtime = buildRuntime(child)));
    return runtime;
  };
}

export async function closeSharedPools(): Promise<void> {
  await mcpClientPool.closeIdle();
  sandboxConnectionPool.clear();
  mcpToolCatalogCache.clear();
}

const ZERO_USAGE = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0 };

function resolveLocalCaller(serializedContext: Record<string, unknown>): TurnCaller | undefined {
  const raw = serializedContext[SessionCallbackKey.name];
  if (raw !== undefined) {
    const parsed = parseSessionCallback(raw);
    if (parsed.ok) {
      return {
        callId: parsed.callback.callId,
        replyTo: { kind: "callback", token: parsed.callback.token, url: parsed.callback.url },
        subagentName: parsed.callback.subagentName,
      };
    }
  }
  return resolveLocalInitialTurnCaller(serializedContext);
}

async function deliverLocalChildResult(
  caller: TurnCaller,
  lifecycle: "parked" | "terminal",
  sessionId: string,
  settled: {
    readonly isError?: boolean;
    readonly output: unknown;
    readonly usage?: import("#shared/token-usage.js").TokenUsage;
  },
): Promise<void> {
  const usageDelta = settled.usage ?? ZERO_USAGE;
  const failed = settled.isError === true;
  const output = failed
    ? { code: "SUBAGENT_EXECUTION_FAILED", message: toErrorMessage(settled.output) }
    : parseJsonValue(settled.output ?? "");
  const result: RuntimeSubagentChildResult = {
    callId: caller.callId,
    ...(failed && { isError: true }),
    kind: "subagent-result",
    origin: "child",
    outcome: {
      kind: lifecycle,
      result: failed
        ? { error: output as { code: string; message: string }, kind: "failed" }
        : { kind: "succeeded", output },
      usageDelta,
    },
    output,
    ...(caller.replyId !== undefined && { replyId: caller.replyId }),
    subagentName: caller.subagentName,
    ...(!failed && settled.usage !== undefined && { usage: settled.usage }),
  };
  if (caller.replyTo.kind === "callback") {
    const body = failed
      ? {
          callId: result.callId,
          error: output,
          kind: "turn.failed",
          outcome: result.outcome,
          sessionId,
          subagentName: result.subagentName,
        }
      : {
          callId: result.callId,
          kind: "turn.completed",
          outcome: result.outcome,
          output,
          sessionId,
          subagentName: result.subagentName,
        };
    await postSessionCallbackRequest({ body, url: caller.replyTo.url });
    return;
  }
  await resumeRoutedHook(caller.replyTo.token, {
    kind: "runtime-action-result",
    results: [result],
  }).catch((error) => {
    if (!isHookNotFound(error)) throw error;
  });
}

const isRecordEnded = (record: SessionRecord | undefined): boolean =>
  record === undefined || isSessionEnded(record);

const isWorkflowMessageBatch = (value: unknown): value is WorkflowToolRunMessageBatch =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly kind?: unknown }).kind === "workflow-batch" &&
  Array.isArray((value as { readonly messages?: unknown }).messages);

function liveSessionAgent(agent: SessionAgent): SessionAgent {
  if (agent.reference.kind !== "runtime") return agent;
  const id = agent.reference.id;
  const current = (): SessionAgent => {
    try {
      return resolveHeldSessionAgent(id);
    } catch {
      return agent;
    }
  };
  return new Proxy(agent, {
    get(_target, prop, receiver) {
      const active = current();
      const value = Reflect.get(active, prop, receiver);
      return typeof value === "function" ? value.bind(active) : value;
    },
    getOwnPropertyDescriptor: (_t, prop) => Reflect.getOwnPropertyDescriptor(current(), prop),
    has: (_t, prop) => Reflect.has(current(), prop),
    ownKeys: () => Reflect.ownKeys(current()),
  });
}

function buildStepInput(
  payload: DeliverPayload,
  opts: {
    readonly auth?: import("#channel/types.js").SessionAuthContext | null;
    readonly deliveryId?: string;
    readonly includeEmptyDelivery: boolean;
    readonly includeHistory: boolean;
    readonly principalPolicy?: HarnessStepInput["principalPolicy"];
    readonly steeredBy?: HarnessStepInput["steeredBy"];
    readonly turnPolicy?: HarnessStepInput["turnPolicy"];
  },
): HarnessStepInput {
  const deliveryId = opts.deliveryId ?? `d_${createUlid()}`;
  const answers: readonly SubmittedAnswer[] | undefined =
    payload.answers !== undefined && payload.answers.length > 0
      ? payload.answers.map((answer) => ({
          ...answer,
          deliveryId,
          responseId: `resp_${createUlid()}`,
          ...(opts.auth !== undefined && { responder: opts.auth }),
        }))
      : undefined;
  const hasPayload =
    payload.message !== undefined ||
    answers !== undefined ||
    (payload.context !== undefined && payload.context.length > 0);
  const inputText = typeof payload.inputText === "string" ? payload.inputText : undefined;
  return attachInputText(
    {
      ...(answers !== undefined && { answers }),
      ...(opts.auth !== undefined && { auth: opts.auth }),
      ...(opts.steeredBy !== undefined && { steeredBy: opts.steeredBy }),
      ...(payload.context !== undefined &&
        payload.context.length > 0 && { context: payload.context }),
      ...((opts.includeEmptyDelivery || hasPayload) && {
        deliveries: [
          {
            deliveryId,
            parts: payload.message !== undefined ? userPartsOf(payload.message) : [],
          },
        ],
      }),
      ...(opts.includeHistory &&
        payload.history !== undefined &&
        payload.history.length > 0 && { history: payload.history }),
      ...(payload.message !== undefined && { message: payload.message }),
      ...(payload.outputSchema !== undefined && { outputSchema: payload.outputSchema }),
      ...(opts.principalPolicy !== undefined && { principalPolicy: opts.principalPolicy }),
      ...(opts.turnPolicy !== undefined && { turnPolicy: opts.turnPolicy }),
    },
    inputText,
  );
}

export function createLocalRuntime(
  config: SessionRuntimeConfig,
  options: LocalRuntimeOptions = {},
): LocalRuntime {
  ensureEveCoreHostRegistered();
  const now = options.now ?? Date.now;
  const storage = options.storage ?? createMemoryStorage();
  const lines = createStoredLineStore(storage);
  const timers = createLocalTimers(now);
  const hookMailbox = createHookMailbox();
  const toolStubs = createInProcessToolStubs();
  const { idle, waitGrace, working } = createIdleTracker();
  const releases: (() => void)[] = [];
  const streams = new Set<string>();
  const expirations = new Map<string, () => Promise<void>>();
  const sessionRetentions = new Map<string, number>();
  const sessionContinuations = new Map<string, string>();
  const sessionTimeoutCancels = new Map<string, () => void>();
  const taskWaitTimers = new Map<string, () => void>();
  const sessionAgents = new Map<string, SessionAgent>();
  const sessionCallers = new Map<string, TurnCaller>();
  const sessionDrives = new Map<string, Promise<void>>();
  const queuedSends = new Map<
    string,
    Array<{ input: HarnessStepInput; readonly principalKey: string | undefined }>
  >();
  const activeSlices = new Map<string, number>();
  const sliceIdleWaiters = new Map<string, Set<() => void>>();
  const sessionLanes = new Map<string, Promise<unknown>>();
  const activeSessions = new Set<string>();
  const actorCache = new WeakMap<SessionAgent, FencedActorRuntime>();
  let defaultAgentPromise: Promise<SessionAgent> | undefined;
  let disposed = false;

  const trackSlice = async <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
    activeSlices.set(sessionId, (activeSlices.get(sessionId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const left = (activeSlices.get(sessionId) ?? 1) - 1;
      if (left === 0) {
        activeSlices.delete(sessionId);
        const waiters = sliceIdleWaiters.get(sessionId);
        if (waiters !== undefined) {
          sliceIdleWaiters.delete(sessionId);
          for (const resolve of waiters) resolve();
        }
      } else {
        activeSlices.set(sessionId, left);
      }
    }
  };

  const waitSliceIdle = async (sessionId: string): Promise<void> => {
    while ((activeSlices.get(sessionId) ?? 0) > 0) {
      await new Promise<void>((resolve) => {
        let waiters = sliceIdleWaiters.get(sessionId);
        if (waiters === undefined) sliceIdleWaiters.set(sessionId, (waiters = new Set()));
        waiters.add(resolve);
      });
    }
  };

  const enqueueSession = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const prev = sessionLanes.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tail = next
      .catch(() => undefined)
      .finally(() => {
        if (sessionLanes.get(sessionId) === tail) sessionLanes.delete(sessionId);
      });
    sessionLanes.set(sessionId, tail);
    return next;
  };

  const holdStream = (sessionId: string) => {
    if (streams.has(sessionId)) return;
    streams.add(sessionId);
    releases.push(registerSessionLineStore(sessionId, lines));
  };

  const adoptStored = async (sessionId: string) => {
    if (disposed || streams.has(sessionId)) return;
    if ((await lines.has(sessionId)) && !hasSessionLineStore(sessionId)) holdStream(sessionId);
  };

  const readRecord = async (sessionId: string): Promise<SessionRecord | undefined> => {
    const entry = await storage.get(sessionStorageKey(sessionId));
    return entry === undefined ? undefined : parseSessionRecord(entry.value);
  };

  const purgeSession = async (sessionId: string) => {
    const record = await readRecord(sessionId);
    if (record !== undefined && record.historyChunkIds.length > 0) {
      await deleteHistoryChunks(storage, record.historyChunkIds);
    }
    await storage.delete(sessionStorageKey(sessionId));
    await storage.deletePrefix?.(`${ALARM_KEY_PREFIX}${sessionId}:`);
    const cont = sessionContinuations.get(sessionId);
    if (cont !== undefined) {
      sessionContinuations.delete(sessionId);
      await storage.delete(contStorageKey(cont));
    }
    await lines.expire(sessionId);
  };

  const expireSoon = (sessionId: string) => {
    let inFlightExpire: Promise<void> | undefined;
    const expire = () =>
      (inFlightExpire ??= purgeSession(sessionId).then(
        () => void expirations.delete(sessionId),
        (error: unknown) => {
          inFlightExpire = undefined;
          throw error;
        },
      ));
    expirations.set(sessionId, expire);
    timers.schedule(now() + 50, () => void expire().catch(() => {}));
  };

  const cleanupEndedSession = (sessionId: string) => {
    queuedSends.delete(sessionId);
    sessionTimeoutCancels.get(sessionId)?.();
    sessionTimeoutCancels.delete(sessionId);
    activeSessions.delete(sessionId);
    const cont = sessionContinuations.get(sessionId);
    if (cont !== undefined) void storage.delete(contStorageKey(cont)).catch(() => {});
    if (sessionRetentions.get(sessionId) === 0) {
      sessionRetentions.delete(sessionId);
      expireSoon(sessionId);
    }
  };

  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const signInCallbacks: SignInCallbacks | undefined =
    callbackBaseUrl === undefined ? undefined : { callbackBaseUrl, deliver: deliverRouted };

  const baseLifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      await driveDeliver(sessionId, { authorizationCallbacks: [callback] });
    },
  });

  const localStepLifecycle: StepLifecyclePort = {
    async openStep(stepArgs) {
      const { agent, ctx, session } = stepArgs;
      if (ctx.get(ContinuationTokenKey) === undefined) {
        ctx.set(
          ContinuationTokenKey,
          sessionContinuations.get(session.sessionId) ?? sessionCommandHookToken(session.sessionId),
        );
      }
      if (ctx.get(SessionInboxKey) === undefined) {
        ctx.set(SessionInboxKey, {
          inbox: sessionInboxHookToken(sessionCommandHookToken(session.sessionId)),
          sessionId: session.sessionId,
        });
      }
      const stubs = ctx.get(ToolStubsKey);
      if (stubs !== undefined) {
        ctx.setVirtualContext(ToolStubPlaybackKey, toolStubPlayback(toolStubs, stubs));
      }
      if (ctx.get(ChannelKey) !== undefined && ctx.get(ToolChannelKey) === undefined) {
        ctx.setVirtualContext(ToolChannelKey, {
          channel: channelOf(ctx),
          to: createToolChannelTo({
            createRuntime: () => NO_STEP_RUNTIME,
            delegated: false,
            loadAgent: () => agent,
          }),
        });
      }
      if (ctx.get(ChannelDeliveryKey) === undefined) {
        ctx.set(ChannelDeliveryKey, {
          channelKind: "http",
          channelName: "http",
          deliveryId: `d_${createUlid()}`,
        });
      }
      const scope = (await baseLifecycle.port.openStep?.(stepArgs)) ?? {
        commit: async (next) => next,
        dispose: async () => {},
        rollback: async () => {},
        session: stepArgs.session,
      };
      await restoreStack(ctx, {
        abortSignal: stepArgs.abortSignal,
        conversation: scope.session.history,
        revision: await agent.revision(),
      });
      return scope;
    },
    async onPublish(args) {
      await baseLifecycle.port.onPublish?.(args);
      const channel = args.ctx.get(ChannelKey);
      if (channel === undefined) return;
      const events = Array.isArray(args.publication) ? args.publication : [args.publication];
      const adapterCtx = { ctx: args.ctx, state: channel.state ?? {}, view: args.view };
      for (const event of events) {
        const handler: unknown = Reflect.get(channel, event.type);
        if (typeof handler === "function") {
          await (handler as (ev: typeof event, ctx: typeof adapterCtx) => Promise<void> | void)(
            event,
            adapterCtx,
          );
        }
      }
    },
  };

  const toolsForAgent = (agent: SessionAgent): HarnessToolMap => {
    let cachedTurnAgent: unknown;
    let cachedTools: HarnessToolMap = new Map();
    const current = (): HarnessToolMap => {
      const compiled = agent.compiled;
      if (compiled === undefined) return new Map();
      if (compiled.turnAgent !== cachedTurnAgent) {
        cachedTurnAgent = compiled.turnAgent;
        cachedTools = createNodeHarnessTools({
          node: { ...(compiled.node ?? compiled.graph.root), turnAgent: compiled.turnAgent },
        });
      }
      return cachedTools;
    };
    return new Proxy(new Map() as HarnessToolMap, {
      get(_target, prop) {
        const map = current();
        const value = Reflect.get(map, prop, map);
        return typeof value === "function" ? value.bind(map) : value;
      },
    });
  };

  const actorForAgent = (agent: SessionAgent): FencedActorRuntime => {
    const cached = actorCache.get(agent);
    if (cached !== undefined) return cached;
    const live = liveSessionAgent(agent);
    const fenced = createFencedActorRuntime({
      agent: live,
      capabilities: { requestInput: true },
      continuations: defaultContinuationDrivers(),
      hostPorts: { ...coreHost(), stepLifecycle: localStepLifecycle },
      lines,
      now,
      resolveModel: (reference) => {
        const compiled = live.compiled;
        return compiled !== undefined
          ? createRuntimeModelResolver({ graph: compiled.graph, nodeId: compiled.nodeId })(
              reference,
            )
          : resolveRuntimeModelReference(reference);
      },
      storage,
      tools: toolsForAgent(live),
    });
    actorCache.set(agent, fenced);
    return fenced;
  };

  const resolveDefaultAgent = async (): Promise<SessionAgent> =>
    config.agent ??
    (defaultAgentPromise ??= loadCompiledSessionAgent({
      compiledArtifactsSource: config.compiledArtifactsSource,
      nodeId: config.nodeId,
    }));

  const agentForSession = async (sessionId: string): Promise<SessionAgent> => {
    let agent = sessionAgents.get(sessionId);
    if (agent === undefined) {
      agent = await resolveDefaultAgent();
      sessionAgents.set(sessionId, agent);
    }
    return agent;
  };

  const actorForSession = async (sessionId: string): Promise<FencedActorRuntime> =>
    actorForAgent(await agentForSession(sessionId));

  const withRecordCursor = async <T>(
    sessionId: string,
    fn: (cursor: SessionStateCursor) => Promise<T>,
  ): Promise<T | undefined> => {
    const record = await readRecord(sessionId);
    if (record === undefined) return undefined;
    const hydrated = await hydrateHarnessSession(storage, record);
    const sessionState = createDurableSessionState({ session: hydrated });
    const agent = await agentForSession(sessionId);
    const serializedContext: Record<string, unknown> = {
      ...joinSessionContext(record),
      [SESSION_AGENT_CONTEXT_KEY_NAME]: agent.reference,
    };
    const chunks: Uint8Array[] = [];
    const cursor = new SessionStateCursor({
      history: hydrated.history,
      inbox: { claimSessionHooks: async () => {} },
      serializedContext,
      sessionState,
      sessionWritable: new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(chunk);
        },
      }),
    });
    const result = await fn(cursor);
    const updatedSession = readDurableSession(cursor.sessionState);
    const stateChanged =
      updatedSession.state !== hydrated.state ||
      updatedSession.compaction !== hydrated.compaction ||
      updatedSession.outputSchema !== hydrated.outputSchema;
    const contextChanged = cursor.serializedContext !== serializedContext;
    if (stateChanged || contextChanged || chunks.length > 0) {
      const nextContext = splitSessionContext(cursor.serializedContext);
      const written = await casSessionRecord(storage, sessionId, (current) => {
        if (current === undefined) return { kind: "done", result: undefined };
        const baseSeq = current.nextLineSeq ?? 0;
        const appended = chunks.map((chunk, i) => ({
          encoded: bytesToBase64(chunk),
          seq: baseSeq + i,
        }));
        const nextRecord: SessionRecord = {
          ...current,
          ...(contextChanged && nextContext),
          ...(stateChanged && {
            ...(updatedSession.compaction !== undefined && {
              compaction: updatedSession.compaction,
            }),
            ...(updatedSession.outputSchema !== undefined && {
              outputSchema: updatedSession.outputSchema,
            }),
            state: updatedSession.state,
          }),
          ...(appended.length > 0 && {
            nextLineSeq: baseSeq + appended.length,
            pendingLines: [...(current.pendingLines ?? []), ...appended],
          }),
          updatedAt: now(),
        };
        return { kind: "write", record: nextRecord, result: nextRecord };
      });
      if (written !== undefined && chunks.length > 0) await lines.drain(written);
    }
    return result;
  };

  const runs = createInProcessRuns({
    callbackBaseUrl,
    cross: async <T>(value: T) => value,
    dispatchSession: (input) => dispatchSessionById(input),
    mailbox: hookMailbox,
    runtimeFor: (child) => runtimeFor(child),
    timers,
    toolStubs,
  });

  const applyMessages = applyRunMessagesOn({
    recordRemoteBinding:
      callbackBaseUrl === undefined
        ? async () => unavailable("A remote agent")
        : async (parentId, b) => registerInProcessRemoteBinding(parentId, b.childSessionId, b),
    stopLate: runs.stopLate,
  });

  const dispatchRuns = dispatchCoordinationOn(runs.startRun);

  const resolveTimedOutTaskWait = async (
    sessionId: string,
    callId: string,
    elapsedMs: number,
  ): Promise<void> => {
    const result = await enqueueSession(sessionId, async () => {
      await waitSliceIdle(sessionId);
      return await withRecordCursor(sessionId, async (cursor) => {
        const call = storedProjection(readDurableSession(cursor.sessionState).state).view.calls[
          callId
        ];
        if (call === undefined || call.status === "settled") return undefined;
        const waitResult = sessionTaskWaitResult(cursor, { interrupted: false, timedOut: true });
        return waitResult === undefined
          ? undefined
          : taskToolResult(
              callId,
              TASK_WAIT_TOOL_NAME,
              renderTaskWaitResult(waitResult, elapsedMs),
            );
      });
    });
    if (result !== undefined) await driveDeliver(sessionId, { runtimeActionResults: [result] });
  };

  const resolveOpenTaskTools = async (
    sessionId: string,
    cursor: SessionStateCursor,
  ): Promise<RuntimeActionResult[]> => {
    const projection = storedProjection(readDurableSession(cursor.sessionState).state);
    if (activeTurnIdOf(projection) === undefined) return [];
    const results: RuntimeActionResult[] = [];
    for (const call of Object.values(projection.view.calls)) {
      if (call.status === "settled") continue;
      if (call.capability.name === TASK_CANCEL_TOOL_NAME) {
        const input = call.input as { readonly taskId?: unknown } | undefined;
        results.push(
          await answerTaskCancel(cursor, {
            callId: call.callId,
            kind: TASK_CANCEL_TOOL_NAME,
            taskId: typeof input?.taskId === "string" ? input.taskId : "",
          }),
        );
      } else if (call.capability.name === TASK_WAIT_TOOL_NAME) {
        const waitResult = sessionTaskWaitResult(cursor, { interrupted: false, timedOut: false });
        if (waitResult !== undefined) {
          taskWaitTimers.get(call.callId)?.();
          taskWaitTimers.delete(call.callId);
          results.push(
            taskToolResult(call.callId, TASK_WAIT_TOOL_NAME, renderTaskWaitResult(waitResult, 0)),
          );
        } else if (!taskWaitTimers.has(call.callId)) {
          const input = call.input as { readonly timeoutSeconds?: unknown } | undefined;
          if (typeof input?.timeoutSeconds === "number" && input.timeoutSeconds > 0) {
            const delayMs = Math.round(input.timeoutSeconds * 1_000);
            taskWaitTimers.set(
              call.callId,
              timers.schedule(now() + delayMs, () => {
                taskWaitTimers.delete(call.callId);
                void resolveTimedOutTaskWait(sessionId, call.callId, delayMs).catch(() => {});
              }),
            );
          }
        }
      }
    }
    return results;
  };

  const drainWorkflowTasks = async (sessionId: string): Promise<void> => {
    const immediateResults = await enqueueSession(sessionId, async () => {
      if (isRecordEnded(await readRecord(sessionId))) return undefined;
      return await withRecordCursor(sessionId, async (cursor) => {
        const results: RuntimeActionResult[] = [];
        const prepared = await prepareCoordinationDispatch({
          serializedContext: cursor.serializedContext,
          sessionState: cursor.sessionState,
        });
        if (prepared !== undefined) {
          const dispatched = await cursor.advance(({ serializedContext, sessionState }) =>
            dispatchRuns({
              serializedContext,
              sessionState,
              workflowToolRunOwner: {
                inbox: sessionInboxHookToken(sessionCommandHookToken(sessionId)),
              },
            }),
          );
          const { executing, refused, started } = dispatched.pending;
          if (executing.length > 0 || started.length > 0 || refused.length > 0) {
            await cursor.advance((state) =>
              publishDispatchedCallsStep({ ...state, pending: dispatched.pending }),
            );
          }
          results.push(...dispatched.results);
        }
        results.push(...(await resolveOpenTaskTools(sessionId, cursor)));
        return results;
      });
    });
    if (immediateResults !== undefined && immediateResults.length > 0) {
      await driveDeliver(sessionId, { runtimeActionResults: immediateResults });
    }
  };

  const drainQueuedSend = (sessionId: string): void => {
    if ((activeSlices.get(sessionId) ?? 0) > 0) return;
    const queue = queuedSends.get(sessionId);
    if (queue === undefined || queue.length === 0) return;
    const next = queue.shift()!;
    if (queue.length === 0) queuedSends.delete(sessionId);
    void driveDeliver(sessionId, next.input).catch(() => {});
  };

  const notifyChildCaller = async (
    sessionId: string,
    lifecycle: "parked" | "terminal",
    settled: {
      readonly isError?: boolean;
      readonly output: unknown;
      readonly usage?: import("#shared/token-usage.js").TokenUsage;
    },
  ): Promise<void> => {
    const caller = sessionCallers.get(sessionId);
    if (caller === undefined) return;
    sessionCallers.delete(sessionId);
    await deliverLocalChildResult(caller, lifecycle, sessionId, settled).catch(() => {});
  };

  const afterActorResult = async (
    sessionId: string,
    result: ActorDeliverResult | undefined,
  ): Promise<void> => {
    if (result === undefined) return;
    if (result.exit?.kind === "ended") {
      await notifyChildCaller(
        sessionId,
        "terminal",
        result.settledTurn ?? { isError: result.exit.isError, output: result.exit.output ?? "" },
      );
      cleanupEndedSession(sessionId);
      return;
    }
    if (result.exit?.kind === "settled" || result.settledTurn !== undefined) {
      await notifyChildCaller(sessionId, "parked", result.settledTurn ?? { output: "" });
      drainQueuedSend(sessionId);
      return;
    }
    if (result.cancelled === true) {
      drainQueuedSend(sessionId);
      return;
    }
    if (result.exit?.kind === "waiting") await drainWorkflowTasks(sessionId);
  };

  const driveActor = <T extends ActorDeliverResult | undefined>(
    sessionId: string,
    run: (actor: FencedActorRuntime) => Promise<T>,
  ): Promise<T> => {
    const work = working(async () => {
      const actor = await actorForSession(sessionId);
      const result = await trackSlice(sessionId, () => run(actor));
      await afterActorResult(sessionId, result);
      return result;
    });
    const tracked = work.then(
      () => undefined,
      () => undefined,
    );
    sessionDrives.set(sessionId, tracked);
    void tracked.finally(() => {
      if (sessionDrives.get(sessionId) === tracked) sessionDrives.delete(sessionId);
    });
    return work;
  };

  const driveDeliver = (sessionId: string, input: HarnessStepInput, onAccepted?: () => void) =>
    driveActor(sessionId, (actor) =>
      actor.deliver(sessionId, input, onAccepted === undefined ? undefined : { onAccepted }),
    );

  const driveWake = (sessionId: string) =>
    driveActor(sessionId, async (actor) => {
      await casSessionRecord(storage, sessionId, (current) =>
        current === undefined
          ? { kind: "done", result: undefined }
          : {
              kind: "write",
              record: { ...current, runnable: true, updatedAt: now() },
              result: true,
            },
      );
      return await actor.wake(sessionId);
    });

  const deliverAndAwaitAccepted = async (sessionId: string, stepInput: HarnessStepInput) => {
    let resolveAccepted!: () => void;
    const accepted = new Promise<void>((resolve) => {
      resolveAccepted = resolve;
    });
    const drivePromise = driveDeliver(sessionId, stepInput, resolveAccepted);
    void drivePromise.catch(() => {});
    await Promise.race([accepted, drivePromise.catch(() => {})]);
  };

  const handleWorkflowBatch = async (
    sessionId: string,
    messages: readonly WorkflowToolRunMessage[],
  ): Promise<void> => {
    const followUp = await enqueueSession(sessionId, async () => {
      await waitSliceIdle(sessionId);
      const results: RuntimeActionResult[] = [];
      let applied = false;
      for (let index = 0; index < messages.length;) {
        const message = messages[index]!;
        if (isAppliedRunMessage(message)) {
          const batch: AppliedRunMessage[] = [message];
          for (
            index += 1;
            index < messages.length && isAppliedRunMessage(messages[index]!);
            index += 1
          ) {
            batch.push(messages[index]! as AppliedRunMessage);
          }
          await withRecordCursor(sessionId, (cursor) =>
            cursor.advance((state) => applyMessages({ ...state, messages: batch })),
          );
          applied = true;
          continue;
        }
        index += 1;
        const result = await withRecordCursor(sessionId, (cursor) =>
          handleWorkflowToolRunMessage({ cursor, message }),
        );
        if (result !== undefined) results.push(result);
      }
      if (applied) {
        const taskToolResults = await withRecordCursor(sessionId, (cursor) =>
          resolveOpenTaskTools(sessionId, cursor),
        );
        if (taskToolResults !== undefined && taskToolResults.length > 0) {
          results.push(...taskToolResults);
        }
      }
      let wakeForTasks = false;
      if (applied && results.length === 0) {
        const latest = await readRecord(sessionId);
        if (!isRecordEnded(latest)) {
          wakeForTasks = taskPauseWake(readTaskTable(latest!.state), false) !== undefined;
        }
      }
      return { results, wakeForTasks };
    });
    if (followUp.results.length > 0) {
      await driveDeliver(sessionId, { runtimeActionResults: followUp.results });
    } else if (followUp.wakeForTasks) {
      await driveWake(sessionId);
    }
  };

  const resolveActiveSessionId = async (token: string): Promise<string | undefined> => {
    const fromCmd = extractSessionIdFromCommandToken(token);
    if (fromCmd !== undefined) {
      return isRecordEnded(await readRecord(fromCmd)) ? undefined : fromCmd;
    }
    const stored = await storage.get(contStorageKey(token));
    if (stored === undefined) return undefined;
    if (isRecordEnded(await readRecord(stored.value))) {
      await storage.delete(contStorageKey(token)).catch(() => {});
      return undefined;
    }
    return stored.value;
  };

  const deliverCommand = async <TCommand extends SessionCommand>(
    token: string,
    command: TCommand,
  ): Promise<SessionCommandResult<TCommand>> => {
    const identified = identifyCommand(command);
    const sessionId = await resolveActiveSessionId(token);
    if (sessionId === undefined) return inactiveCommandResult(identified);
    await adoptStored(sessionId);

    if (identified.kind === "emit-data") {
      return (await emitOutOfBandData(lines, sessionId, identified.data)) === "appended"
        ? activeCommandResult(identified, sessionId)
        : inactiveCommandResult(identified);
    }

    if (identified.kind === "send") {
      if (identified.caller !== undefined) sessionCallers.set(sessionId, identified.caller);
      const currentRecord = await readRecord(sessionId);
      const currentView =
        currentRecord?.state !== undefined ? storedProjection(currentRecord.state).view : undefined;
      if (
        currentView !== undefined &&
        Object.values(currentView.interactions).some(
          (row) => row.status === "open" && row.origin !== undefined,
        )
      ) {
        const deliveryHook: DeliverHookPayload = {
          ...(identified.auth !== undefined && { auth: identified.auth }),
          ...(identified.delivery !== undefined && {
            deliveryMetadata: [{ ...identified.delivery, payloadIndex: 0 }],
          }),
          kind: "deliver",
          payloads: [identified.payload],
          ...(identified.principalPolicy !== undefined && {
            principalPolicy: identified.principalPolicy,
          }),
          ...(identified.turnPolicy !== undefined && { turnPolicy: identified.turnPolicy }),
        };
        const ingested = await enqueueSession(sessionId, async () => {
          await waitSliceIdle(sessionId);
          return await withRecordCursor(sessionId, (cursor) =>
            cursor.advance((state) => ingestDelivery({ ...state, delivery: deliveryHook })),
          );
        });
        if (ingested?.kind === "consumed") return activeCommandResult(identified, sessionId);
      }
      const stepInput = buildStepInput(identified.payload, {
        auth: identified.auth,
        deliveryId: identified.delivery?.deliveryId,
        includeEmptyDelivery: true,
        includeHistory: true,
        principalPolicy: identified.principalPolicy,
        steeredBy: identified.steeredBy,
        turnPolicy: identified.turnPolicy,
      });
      const hasActiveTurn =
        (activeSlices.get(sessionId) ?? 0) > 0 ||
        (currentRecord?.state !== undefined &&
          activeTurnIdOf(storedProjection(currentRecord.state)) !== undefined);
      if (
        identified.turnPolicy === "queue" &&
        (hasActiveTurn || (queuedSends.get(sessionId)?.length ?? 0) > 0)
      ) {
        const principalKey = principalOf(stepInput.auth);
        let queue = queuedSends.get(sessionId);
        if (queue === undefined) queuedSends.set(sessionId, (queue = []));
        const last = queue.at(-1);
        if (
          last !== undefined &&
          principalKey !== ANONYMOUS_PRINCIPAL &&
          last.principalKey === principalKey
        ) {
          last.input = {
            ...last.input,
            ...coalesceTurnInputs(last.input, stepInput),
            deliveries: [...(last.input.deliveries ?? []), ...(stepInput.deliveries ?? [])],
          };
        } else {
          queue.push({ input: stepInput, principalKey });
        }
        return activeCommandResult(identified, sessionId);
      }
      await deliverAndAwaitAccepted(sessionId, stepInput);
      return activeCommandResult(identified, sessionId);
    }

    const actor = await actorForSession(sessionId);
    if (identified.kind === "cancel") {
      await working(async () => {
        await withRecordCursor(sessionId, (cursor) =>
          cancelWorkingTasks(cursor, "turn-cancelled", { turnCalls: true }),
        );
        await actor.cancel(sessionId, { turnId: identified.turnId });
        const control = controlDeliveryOf(identified);
        await enqueueSession(sessionId, async () => {
          await waitSliceIdle(sessionId);
          await withRecordCursor(sessionId, (cursor) =>
            cursor.advance((state) =>
              withSessionStateDelta(state, (target) =>
                commitSessionStep(
                  target,
                  (view) => [
                    unchangedBy(admitControl(control, "cancel", { applied: true }), view.turn),
                  ],
                  { origin: "own" },
                ),
              ),
            ),
          );
        });
        drainQueuedSend(sessionId);
      });
      return activeCommandResult(identified, sessionId);
    }

    if (identified.kind === "clear") {
      void working(() => actor.clear(sessionId, controlDeliveryOf(identified))).catch(() => {});
      return activeCommandResult(identified, sessionId);
    }

    if (identified.kind === "compact") {
      void working(() =>
        actor.compact(sessionId, { delivery: controlDeliveryOf(identified) }),
      ).catch(() => {});
      return activeCommandResult(identified, sessionId);
    }

    if (identified.kind === "reset") {
      await working(async () => {
        await withRecordCursor(sessionId, (cursor) =>
          cancelWorkingTasks(cursor, "turn-ended", { turnCalls: true }),
        );
        await actor.end(sessionId, identified.reason, controlDeliveryOf(identified));
        cleanupEndedSession(sessionId);
      });
      return activeCommandResult(identified, sessionId);
    }

    return inactiveCommandResult(identified);
  };

  const dispatchSessionById: Runtime["dispatchSession"] = ({ command, sessionId }) =>
    deliverCommand(sessionCommandHookToken(sessionId), command);

  releases.push(
    registerHost({
      deliver: async (token, payload) => {
        const direct = await hookMailbox.deliver(token, payload);
        if (direct !== undefined) return direct.kind;
        const sessionId = await resolveActiveSessionId(logicalSessionInboxToken(token) ?? token);
        if (sessionId === undefined) return undefined;
        if (isWorkflowMessageBatch(payload)) {
          await working(() => handleWorkflowBatch(sessionId, payload.messages));
          return "delivered";
        }
        if (isWorkflowMessage(payload as never)) {
          await working(() => handleWorkflowBatch(sessionId, [payload as WorkflowToolRunMessage]));
          return "delivered";
        }
        if (
          payload !== null &&
          typeof payload === "object" &&
          "payloads" in payload &&
          Array.isArray((payload as DeliverHookPayload).payloads)
        ) {
          const hookPayload = payload as DeliverHookPayload;
          const callbacks: AuthorizationCallbackInput[] = [];
          const regular: DeliverPayload[] = [];
          for (const entry of hookPayload.payloads) {
            const cb = entry.authorizationCallback as AuthorizationCallbackInput | undefined;
            if (cb !== undefined && cb !== null && typeof cb.attemptId === "string") {
              callbacks.push(cb);
            } else {
              regular.push(entry);
            }
          }
          if (callbacks.length > 0) {
            await driveDeliver(sessionId, { authorizationCallbacks: callbacks });
          }
          for (let i = 0; i < regular.length; i += 1) {
            const meta = hookPayload.deliveryMetadata?.find((m) => m.payloadIndex === i);
            await deliverCommand(sessionCommandHookToken(sessionId), {
              ...(hookPayload.auth !== undefined && { auth: hookPayload.auth }),
              ...(meta !== undefined && { delivery: meta }),
              kind: "send",
              payload: regular[i]!,
              ...(hookPayload.principalPolicy !== undefined && {
                principalPolicy: hookPayload.principalPolicy,
              }),
              ...(hookPayload.turnPolicy !== undefined && { turnPolicy: hookPayload.turnPolicy }),
            });
          }
          if (callbacks.length > 0 || regular.length > 0) return "delivered";
        }
        return undefined;
      },
      runEnded: runs.runEnded,
      cancelRun: runs.cancelRun,
      signInCallbacks: (sessionId) => (activeSessions.has(sessionId) ? signInCallbacks : undefined),
    }),
  );

  const dispose = async () => {
    disposed = true;
    await runs.stopAll("The in-process host is stopping.");
    await waitGrace(options.disposeGraceMs ?? 5_000);
    hookMailbox.closeAll();
    await Promise.all(sessionDrives.values());
    try {
      await Promise.all([...expirations.values()].map((expire) => expire()));
    } finally {
      await baseLifecycle.close().catch(() => {});
      await closeSharedPools();
      timers.dispose();
      for (const release of releases.splice(0)) release();
    }
  };

  const claimContinuation = async (
    token: string,
    sessionId: string,
  ): Promise<{ readonly claimed: true } | { readonly claimed: false; readonly holder: string }> => {
    const key = contStorageKey(token);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if ((await storage.cas(key, null, sessionId)).ok) return { claimed: true };
      const existing = await storage.get(key);
      if (existing === undefined) continue;
      if (!isRecordEnded(await readRecord(existing.value))) {
        return { claimed: false, holder: existing.value };
      }
      if ((await storage.cas(key, existing.version, sessionId)).ok) return { claimed: true };
    }
    const existing = await storage.get(key);
    return existing !== undefined ? { claimed: false, holder: existing.value } : { claimed: true };
  };

  const seedSession = async (
    agent: SessionAgent,
    sessionId: string,
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
    attributes: Readonly<Record<string, string>>,
    continuationToken: string | undefined,
  ): Promise<void> => {
    holdStream(sessionId);
    await lines.prepare(sessionId);
    sessionAgents.set(sessionId, agent);
    activeSessions.add(sessionId);
    if (continuationToken !== undefined) sessionContinuations.set(sessionId, continuationToken);
    if (entry.retention === 0) sessionRetentions.set(sessionId, 0);
    const createdAt = new Date(now());
    releases.push(
      registerInProcessRun(sessionId, () => ({
        attributes,
        createdAt,
        runId: sessionId,
        status: activeSessions.has(sessionId) ? "running" : "completed",
      })),
    );
    const initialCaller = resolveLocalCaller(entry.serializedContext);
    if (initialCaller !== undefined) sessionCallers.set(sessionId, initialCaller);
    const history = entry.input.history;
    const imported =
      history !== undefined && history.length > 0 ? createImportedHistoryMessages(history) : [];
    const historyChunkIds =
      imported.length > 0 ? await saveHistoryChunks(storage, sessionId, imported, []) : [];
    const parentSession = entry.serializedContext[ParentSessionKey.name] as
      | { readonly rootSessionId?: string; readonly sessionId?: string }
      | undefined;
    const rootSessionId = parentSession?.rootSessionId ?? parentSession?.sessionId;
    await casSessionRecord(storage, sessionId, (existing) =>
      existing !== undefined
        ? { kind: "done", result: false }
        : {
            kind: "write",
            record: {
              ...createInitialSessionRecord(sessionId, now(), {
                actorName: agent.name,
                ...(rootSessionId !== undefined && { rootSessionId }),
              }),
              ...splitSessionContext(entry.serializedContext),
              historyChunkIds,
              ...(entry.input.outputSchema !== undefined && {
                outputSchema: entry.input.outputSchema,
              }),
            },
            result: true,
          },
    );
    if (typeof entry.sessionTimeoutMs === "number" && entry.sessionTimeoutMs > 0) {
      sessionTimeoutCancels.set(
        sessionId,
        timers.schedule(now() + entry.sessionTimeoutMs, () => {
          void (async () => {
            await (await actorForSession(sessionId)).end(sessionId, "Session timed out.");
            cleanupEndedSession(sessionId);
          })().catch(() => {});
        }),
      );
    }
  };

  const prewarmSession = async (sessionId: string) => ({
    status: ((await resolveActiveSessionId(sessionCommandHookToken(sessionId))) !== undefined
      ? "ready"
      : "no_active_session") as "ready" | "no_active_session",
  });

  const streamReaders = createSessionStreamReaders(adoptStored);

  const runtimeFor = createCachedRuntimeFactory<LocalRuntime>((cfg) => {
    if (cfg.agent?.reference.kind === "runtime") releases.push(holdSessionAgent(cfg.agent));
    return {
      async createSession(input: RunInput): Promise<RunHandle> {
        const prepared = await prepareInitialEntry(cfg, input);
        const sessionId = `session_${createUlid()}`;
        if (input.continuationToken !== undefined) {
          const claim = await claimContinuation(input.continuationToken, sessionId);
          if (!claim.claimed) {
            if (prepared.entry.continuationConflictCommand !== undefined) {
              await deliverCommand(
                sessionCommandHookToken(claim.holder),
                prepared.entry.continuationConflictCommand,
              );
            }
            const delivery = prepared.input.delivery;
            return {
              sessionId: claim.holder,
              ...(delivery && { deliveryId: delivery.deliveryId }),
              claimedContinuation: false,
              events: readSessionEventStream(claim.holder),
            };
          }
        }
        await seedSession(
          prepared.agent,
          sessionId,
          prepared.entry,
          {
            [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
            ...(input.externalInvocation && buildInvocationAttributes(input.externalInvocation)),
          },
          input.continuationToken,
        );
        const stepInput = buildStepInput(prepared.input.input, {
          auth: prepared.input.auth,
          deliveryId: prepared.input.delivery?.deliveryId,
          includeEmptyDelivery: false,
          includeHistory: false,
        });
        if (stepInput.deliveries !== undefined) {
          await deliverAndAwaitAccepted(sessionId, stepInput);
        } else {
          await driveDeliver(sessionId, {});
        }
        const delivery = prepared.input.delivery;
        let events: ReadableStream | undefined;
        return {
          sessionId,
          ...(delivery && { deliveryId: delivery.deliveryId }),
          get events() {
            return (events ??= readSessionEventStream(sessionId));
          },
        };
      },
      dispatchContinuation: async ({ command, continuationToken }) =>
        command.kind === "prewarm"
          ? ({ status: "unsupported" } as SessionCommandResult<typeof command>)
          : await deliverCommand(continuationToken, command),
      dispatchSession: async ({ command, sessionId }) =>
        command.kind === "prewarm"
          ? ((await prewarmSession(sessionId)) as SessionCommandResult<typeof command>)
          : await deliverCommand(sessionCommandHookToken(sessionId), command),
      prewarmSession,
      resolveContinuation: async (token) => {
        const sessionId = await resolveActiveSessionId(token);
        return sessionId === undefined ? undefined : { sessionId };
      },
      ...streamReaders,
      settled: async (sessionId) => void (await sessionDrives.get(sessionId)),
      idle,
      registerWorkflow: runs.registerWorkflow,
      dispose,
    };
  });

  return runtimeFor(config);
}
