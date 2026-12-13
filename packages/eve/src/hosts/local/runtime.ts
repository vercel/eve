import { buildAdapterContext } from "#channel/adapter-context.js";
import { callAdapterEventHandler } from "#channel/adapter.js";
import { parseSessionCallback } from "#channel/session-callback.js";
import type {
  DeliverHookPayload,
  DeliverPayload,
  RunHandle,
  RunInput,
  Runtime,
  SessionAuthContext,
  SessionCommand,
  SessionCommandResult,
  TurnCaller,
} from "#channel/types.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { coreHost, type StepLifecyclePort } from "#context/core-host.js";
import { CHANNEL_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import {
  CapabilitiesKey,
  ChannelDeliveryKey,
  ContinuationTokenKey,
  ParentSessionKey,
  SessionCallbackKey,
  SessionIdKey,
  SessionInboxKey,
  ToolChannelKey,
  ToolStubsKey,
} from "#context/keys.js";
import {
  isUnattendedTurn,
  readSerializedSessionSchedule,
  turnCapabilities,
} from "#context/session-schedule.js";
import { restoreStack } from "#definitions/cached-slot.js";
import { channelOf } from "#definitions/frame.js";
import { userPartsOf } from "#execution/attachments/user-parts.js";
import { setChannelContext } from "#execution/channel-context.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { prepareCoordinationDispatch } from "#execution/coordination-dispatch-shared.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { createDurableSessionState, readDurableSession } from "#execution/durable-session-store.js";
import { forwardSessionInput } from "#execution/forward-session-input.js";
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
import {
  buildRuntimeIdentity,
  createNodeHarnessTools,
  createRuntimeModelResolver,
} from "#execution/node-step.js";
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
import {
  principalOf as deliveryPrincipalOf,
  toImportedHistoryMessages,
} from "#execution/session/delivery-facts.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { ingestDelivery } from "#execution/session/ingest-delivery.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { waitedCallRuns } from "#execution/stop-runs.js";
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
import { sessionView, unchangedBy } from "#harness/session-machine/commit.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import { admitDeliveries, settleControl } from "#harness/session-machine/deliveries.js";
import { storedProjection, turnPosition } from "#harness/session-machine/view.js";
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
  ALARM_INDEXED_SENTINEL,
  ALARM_KEY_PREFIX,
  alarmWakeAtOf,
  casSessionRecord,
  createInitialSessionRecord,
  deleteHistoryChunks,
  hydrateHarnessSession,
  joinSessionContext,
  parseSessionRecord,
  scanAlarmIndex,
  SESSION_KEY_PREFIX,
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
  interruptWorkflowToolRun,
} from "#hosts/workflow/tools/apply-run-messages.js";
import {
  bindSessionInstrumentation,
  type ExecutionInstrumentation,
} from "#instrumentation/runtime.js";
import { isSteeringDelivery } from "#kernel/admission.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import { taskToolResult } from "#protocol/task-calls.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import { deserializeRuntimeAdapter } from "#runtime/channels/registry.js";
import { ensureEveCoreHostRegistered } from "#runtime/register-eve-host.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { loadCompiledSessionAgent } from "#runtime/sessions/compiled-session-agent.js";
import { ChannelKey, resolveSessionAgent } from "#runtime/sessions/runtime-context-keys.js";
import {
  holdSessionAgent,
  resolveHeldSessionAgent,
  type SessionAgent,
  type SessionAgentReference,
} from "#runtime/sessions/session-agent.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import type { RuntimeActionResult, RuntimeSubagentChildResult } from "#shared/action-types.js";
import { bytesToBase64 } from "#shared/bytes.js";
import { toErrorMessage } from "#shared/errors.js";
import { principalOf } from "#kernel/principal.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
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
import type { StubScope } from "#tool-stubs/types.js";
import { prepareChannelDelivery } from "./channel-delivery.js";
import { idleCoalesceCount } from "./idle-coalescing.js";
import { createHookMailbox } from "./hook-mailbox.js";
import { createInProcessRuns, type WorkflowFunction } from "./runs.js";
import { createLocalTimers } from "./timers.js";
import { createInProcessToolStubs } from "./tool-stubs.js";

const CONT_KEY_PREFIX = "local:cont:";
const contStorageKey = (token: string) => `${CONT_KEY_PREFIX}${token}`;
const SESSION_CMD_PREFIX = "eve:session:";
const SESSION_CMD_SUFFIX = ":inbox";
const AUTH_HOOK_PREFIX = "eve:auth:";
const SESSION_TIMEOUT_KEY_PREFIX = "local:session-timeout:";
const sessionTimeoutStorageKey = (sessionId: string) => `${SESSION_TIMEOUT_KEY_PREFIX}${sessionId}`;
const SESSION_AGENT_KEY_PREFIX = "local:session-agent:";
const sessionAgentStorageKey = (sessionId: string) => `${SESSION_AGENT_KEY_PREFIX}${sessionId}`;

interface PersistedSessionAgent {
  readonly nodeId?: string;
  readonly reference: SessionAgentReference;
  readonly root: boolean;
}

const nextMacrotask = (): Promise<void> => new Promise((r) => setImmediate(r));

function extractSessionIdFromCommandToken(token: string): string | undefined {
  if (!token.startsWith(SESSION_CMD_PREFIX) || !token.endsWith(SESSION_CMD_SUFFIX)) {
    return undefined;
  }
  const id = token.slice(SESSION_CMD_PREFIX.length, -SESSION_CMD_SUFFIX.length);
  return id.length > 0 ? id : undefined;
}

function extractSessionIdFromAuthHookToken(token: string): string | undefined {
  if (!token.startsWith(AUTH_HOOK_PREFIX)) return undefined;
  const rest = token.slice(AUTH_HOOK_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return undefined;
  return rest.slice(0, sep);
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
    readonly cancelled?: boolean;
    readonly output: unknown;
    readonly usage?: import("#shared/token-usage.js").TokenUsage;
  },
): Promise<void> {
  const usageDelta = settled.usage ?? ZERO_USAGE;
  const cancelled = settled.cancelled === true;
  const failed = settled.isError === true;
  const output = cancelled
    ? { code: "SUBAGENT_EXECUTION_FAILED", message: "The agent invocation was cancelled." }
    : failed
      ? { code: "SUBAGENT_EXECUTION_FAILED", message: toErrorMessage(settled.output) }
      : parseJsonValue(settled.output ?? "");
  const result: RuntimeSubagentChildResult = {
    callId: caller.callId,
    ...((failed || cancelled) && { isError: true }),
    kind: "subagent-result",
    origin: "child",
    outcome: {
      kind: lifecycle,
      result: cancelled
        ? { kind: "cancelled" }
        : failed
          ? { error: output as { code: string; message: string }, kind: "failed" }
          : { kind: "succeeded", output },
      usageDelta,
    },
    output,
    ...(caller.replyId !== undefined && { replyId: caller.replyId }),
    subagentName: caller.subagentName,
    ...(!failed && !cancelled && settled.usage !== undefined && { usage: settled.usage }),
  };
  if (caller.replyTo.kind === "callback") {
    const body =
      failed || cancelled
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

const asStateRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

const asChannelSerialized = (
  value: unknown,
): { readonly kind: string; readonly state: Record<string, unknown> } | undefined => {
  const record = asStateRecord(value);
  if (record === undefined || typeof record.kind !== "string") return undefined;
  return { kind: record.kind, state: asStateRecord(record.state) ?? {} };
};

interface SessionIdleState {
  readonly timeoutMs: number;
  deadline: number;
  generation: number;
  cancel?: () => void;
}

interface PersistedSessionDeadline {
  readonly timeoutMs: number | false;
  readonly deadline?: number;
}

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
    readonly source?: DeliverySource;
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
  const clientContext = readClientContext(payload);
  const hasPayload =
    payload.message !== undefined ||
    answers !== undefined ||
    (payload.context !== undefined && payload.context.length > 0) ||
    (clientContext !== undefined && clientContext.length > 0);
  const inputText = typeof payload.inputText === "string" ? payload.inputText : undefined;
  const importedHistory =
    opts.includeHistory && payload.history !== undefined && payload.history.length > 0
      ? toImportedHistoryMessages(payload.history)
      : undefined;
  return attachClientContext(
    attachInputText(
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
              ...(importedHistory !== undefined && { history: importedHistory }),
              parts: payload.message !== undefined ? userPartsOf(payload.message) : [],
              ...(opts.source !== undefined && { source: opts.source }),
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
    ),
    clientContext,
  );
}

const liveLocalOwnerIds = new Set<string>();

function isLocalOwnerAlive(foreignOwnerId: string): boolean {
  if (!foreignOwnerId.startsWith("local:")) return true;
  const pid = Number(foreignOwnerId.split(":")[1]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return liveLocalOwnerIds.has(foreignOwnerId);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

export function createLocalRuntime(
  config: SessionRuntimeConfig,
  options: LocalRuntimeOptions = {},
): LocalRuntime {
  ensureEveCoreHostRegistered();
  const ownerId = `local:${process.pid}:${crypto.randomUUID()}`;
  liveLocalOwnerIds.add(ownerId);
  const disposeAbort = new AbortController();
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
  const sessionIdle = new Map<string, SessionIdleState>();
  let recoveryScan: Promise<void> = Promise.resolve();
  const sessionWakeCancels = new Map<string, () => void>();
  const seedingSessions = new Map<string, Promise<void>>();
  const taskWaitTimers = new Map<string, () => void>();
  const sessionAgents = new Map<string, SessionAgent>();
  const sessionCallers = new Map<string, TurnCaller>();
  const sessionDrives = new Map<string, Promise<void>>();
  const admittedIdempotencyKeys = new Map<string, Set<string>>();
  const pendingHistories = new Map<string, NonNullable<DeliverPayload["history"]>>();
  const sessionStubTokens = new Map<string, string>();
  const stepInstrumentations = new WeakMap<ContextContainer, ExecutionInstrumentation>();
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
    await storage.delete(sessionTimeoutStorageKey(sessionId));
    await storage.delete(sessionAgentStorageKey(sessionId));
    await storage.deletePrefix?.(`${ALARM_KEY_PREFIX}${sessionId}:`);
    if ((await storage.list(SESSION_KEY_PREFIX)).length === 0) {
      await storage.delete(ALARM_INDEXED_SENTINEL);
    }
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
    admittedIdempotencyKeys.delete(sessionId);
    pendingHistories.delete(sessionId);
    const stubToken = sessionStubTokens.get(sessionId);
    if (stubToken !== undefined) {
      sessionStubTokens.delete(sessionId);
      toolStubs.close(stubToken);
    }
    sessionIdle.get(sessionId)?.cancel?.();
    sessionIdle.delete(sessionId);
    sessionWakeCancels.get(sessionId)?.();
    sessionWakeCancels.delete(sessionId);
    activeSessions.delete(sessionId);
    void storage.delete(sessionTimeoutStorageKey(sessionId)).catch(() => {});
    const cont = sessionContinuations.get(sessionId);
    if (cont !== undefined) void storage.delete(contStorageKey(cont)).catch(() => {});
    if (sessionRetentions.get(sessionId) === 0) {
      sessionRetentions.delete(sessionId);
      expireSoon(sessionId);
    }
  };

  const clearSessionIdleDeadline = (sessionId: string) => {
    const entry = sessionIdle.get(sessionId);
    if (entry === undefined) return;
    entry.generation += 1;
    entry.cancel?.();
    entry.cancel = undefined;
  };

  const readPersistedSessionDeadline = async (
    sessionId: string,
  ): Promise<PersistedSessionDeadline> => {
    const entry = await storage.get(sessionTimeoutStorageKey(sessionId));
    if (entry !== undefined) {
      try {
        const parsed = JSON.parse(entry.value) as {
          readonly deadline?: unknown;
          readonly timeoutMs?: unknown;
        };
        if (typeof parsed.timeoutMs === "number" || parsed.timeoutMs === false) {
          return {
            timeoutMs: parsed.timeoutMs,
            ...(typeof parsed.deadline === "number" && { deadline: parsed.deadline }),
          };
        }
      } catch {}
    }
    return {
      timeoutMs: (await agentForSession(sessionId)).settings.limits?.sessionTimeoutMs ?? false,
    };
  };

  const persistSessionDeadline = async (
    sessionId: string,
    timeoutMs: number | false,
    deadline: number | undefined,
  ): Promise<void> => {
    const key = sessionTimeoutStorageKey(sessionId);
    const value = JSON.stringify({
      timeoutMs,
      ...(deadline !== undefined && { deadline }),
    });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const entry = await storage.get(key);
      if ((await storage.cas(key, entry?.version ?? null, value)).ok) return;
    }
  };

  const mergeChannelStatePatch = async (
    sessionId: string,
    statePatch: Record<string, unknown> | undefined,
  ): Promise<void> => {
    if (statePatch === undefined) return;
    await casSessionRecord(storage, sessionId, (current) => {
      if (current === undefined || isRecordEnded(current)) return { kind: "done", result: false };
      const serialized = asChannelSerialized(current.harnessState?.[CHANNEL_CONTEXT_KEY_NAME]);
      if (serialized === undefined) return { kind: "done", result: false };
      return {
        kind: "write",
        record: {
          ...current,
          harnessState: {
            ...current.harnessState,
            [CHANNEL_CONTEXT_KEY_NAME]: {
              ...serialized,
              state: { ...serialized.state, ...statePatch },
            },
          },
          updatedAt: now(),
        },
        result: true,
      };
    });
  };

  const adoptSessionDeadline = async (sessionId: string): Promise<void> => {
    if (disposed) return;
    const record = await readRecord(sessionId);
    if (record === undefined || isRecordEnded(record)) return;
    activeSessions.add(sessionId);
    let entry = sessionIdle.get(sessionId);
    if (entry === undefined) {
      const persisted = await readPersistedSessionDeadline(sessionId);
      if (typeof persisted.timeoutMs !== "number" || persisted.timeoutMs <= 0) return;
      entry = {
        deadline: persisted.deadline ?? now() + persisted.timeoutMs,
        generation: 0,
        timeoutMs: persisted.timeoutMs,
      };
      sessionIdle.set(sessionId, entry);
    }
    armSessionIdleDeadline(sessionId, entry.deadline);
  };

  const sessionIdleForTimeout = (record: SessionRecord | undefined): boolean => {
    if (record === undefined) return false;
    if (isRecordEnded(record)) return false;
    if (record.pendingInputs.length > 0 || record.wakeAt !== undefined) return false;
    if (record.state !== undefined) {
      const projection = storedProjection(record.state);
      if (activeTurnIdOf(projection) !== undefined) return false;
      if (openInteractions(projection.view).length > 0) return false;
    }
    return true;
  };

  const armSessionIdleDeadline = (sessionId: string, deadlineMs?: number): void => {
    const entry = sessionIdle.get(sessionId);
    if (entry === undefined) return;
    clearSessionIdleDeadline(sessionId);
    if (disposed || !activeSessions.has(sessionId)) return;
    if ((activeSlices.get(sessionId) ?? 0) > 0) return;
    if (pendingHistories.has(sessionId)) return;
    const deadline = deadlineMs ?? entry.deadline;
    entry.deadline = deadline;
    const generation = entry.generation;
    const stillCurrent = () =>
      !disposed &&
      sessionIdle.get(sessionId) === entry &&
      entry.generation === generation &&
      activeSessions.has(sessionId);
    let cancel: (() => void) | undefined;
    cancel = timers.schedule(deadline, () => {
      if (sessionIdle.get(sessionId) !== entry || entry.cancel !== cancel) return;
      if (entry.generation !== generation) return;
      entry.cancel = undefined;
      void working(() =>
        enqueueSession(sessionId, async () => {
          if (!stillCurrent() || (activeSlices.get(sessionId) ?? 0) > 0) return;
          if (!sessionIdleForTimeout(await readRecord(sessionId))) return;
          if (!stillCurrent() || (activeSlices.get(sessionId) ?? 0) > 0) return;
          const actor = await actorForSession(sessionId);
          if (!stillCurrent() || (activeSlices.get(sessionId) ?? 0) > 0) return;
          if (!sessionIdleForTimeout(await readRecord(sessionId))) return;
          if (!stillCurrent()) return;
          await actor.end(sessionId, "Session timed out.");
          cleanupEndedSession(sessionId);
        }),
      ).catch(() => {});
    });
    entry.cancel = cancel;
    void persistSessionDeadline(sessionId, entry.timeoutMs, deadline).catch(() => {});
  };

  const restartSessionIdleWindow = (sessionId: string): void => {
    const entry = sessionIdle.get(sessionId);
    if (entry !== undefined) armSessionIdleDeadline(sessionId, now() + entry.timeoutMs);
  };

  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const signInCallbacks: SignInCallbacks | undefined =
    callbackBaseUrl === undefined ? undefined : { callbackBaseUrl, deliver: deliverRouted };

  const baseLifecycle = createRuntimeStepLifecycle({
    callbackBaseUrl,
    deliverAuthorizationCallback: async (sessionId, callback) => {
      if ((activeSlices.get(sessionId) ?? 0) > 0) return;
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
            createRuntime: (child) => runtimeFor(child),
            delegated: ctx.get(ParentSessionKey) !== undefined,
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
      const instrumentation = bindSessionInstrumentation({
        agentName: agent.id,
        ctx,
        rootSessionId: session.rootSessionId ?? session.sessionId,
        sessionId: session.sessionId,
      });
      if (instrumentation !== undefined) stepInstrumentations.set(ctx, instrumentation);
      const execInstrumentation = instrumentation?.prepareExecution();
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
      return {
        ...scope,
        ...(execInstrumentation !== undefined && { instrumentation: execInstrumentation }),
        async dispose() {
          await instrumentation?.flush().catch(() => {});
          await scope.dispose();
        },
      };
    },
    async onPublish(args) {
      await baseLifecycle.port.onPublish?.(args);
      const instrumentation = stepInstrumentations.get(args.ctx);
      if (instrumentation !== undefined) {
        const forward = instrumentation.createHandleEvent({ handleEvent: async () => {} });
        if (forward !== undefined) await forward(args.publication, args.history);
      }
      const adapter = args.ctx.get(ChannelKey);
      const adapterCtx =
        adapter === undefined
          ? undefined
          : { ...buildAdapterContext(adapter, args.ctx), view: args.view };
      const events = Array.isArray(args.publication) ? args.publication : [args.publication];
      for (const event of events) {
        if (await forwardSessionInput(args.ctx, event)) continue;
        if (adapter !== undefined && adapterCtx !== undefined) {
          await callAdapterEventHandler(adapter, event, adapterCtx);
        }
      }
      if (adapter !== undefined && adapterCtx !== undefined) {
        setChannelContext(args.ctx, { ...adapter, state: { ...adapterCtx.state } });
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
      takeIdleCount: idleCoalesceCount,
      continuations: defaultContinuationDrivers(),
      hostPorts: { ...coreHost(), stepLifecycle: localStepLifecycle },
      isOwnerAlive: isLocalOwnerAlive,
      lines,
      now,
      openOnModelStart: true,
      ownerId,
      resolveModel: (reference) => {
        const compiled = live.compiled;
        return compiled !== undefined
          ? createRuntimeModelResolver({ graph: compiled.graph, nodeId: compiled.nodeId })(
              reference,
            )
          : resolveRuntimeModelReference(reference);
      },
      runtimeIdentity: buildRuntimeIdentity(live),
      abortSliceOnShutdown: true,
      shutdownSignal: disposeAbort.signal,
      storage,
      storeProgress: true,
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

  const readPersistedSessionAgent = async (
    sessionId: string,
  ): Promise<PersistedSessionAgent | undefined> => {
    const entry = await storage.get(sessionAgentStorageKey(sessionId));
    if (entry === undefined) return undefined;
    try {
      const parsed = JSON.parse(entry.value) as Partial<PersistedSessionAgent>;
      if (
        parsed.reference !== undefined &&
        typeof parsed.reference === "object" &&
        parsed.reference !== null &&
        (parsed.reference.kind === "bundle" || parsed.reference.kind === "runtime")
      ) {
        return {
          ...(typeof parsed.nodeId === "string" && { nodeId: parsed.nodeId }),
          reference: parsed.reference,
          root: parsed.root === true,
        };
      }
    } catch {}
    return undefined;
  };

  const resolvePersistedSessionAgent = async (
    sessionId: string,
    persisted: PersistedSessionAgent,
  ): Promise<SessionAgent> => {
    if (persisted.reference.kind === "bundle") {
      return await resolveSessionAgent(persisted.reference);
    }
    const defaultAgent = await resolveDefaultAgent();
    if (
      defaultAgent.reference.kind === "runtime" &&
      defaultAgent.reference.id === persisted.reference.id
    ) {
      return defaultAgent;
    }
    try {
      return await resolveSessionAgent(persisted.reference);
    } catch (error) {
      if (persisted.nodeId !== undefined) {
        if (defaultAgent.compiled?.agentGraph !== undefined) {
          const restored = fromAgentGraph(defaultAgent.compiled.agentGraph, {
            nodeId: persisted.nodeId,
          });
          if (restored.reference.kind === "runtime") releases.push(holdSessionAgent(restored));
          return restored;
        }
        if (config.compiledArtifactsSource !== undefined) {
          const restored = await loadCompiledSessionAgent({
            compiledArtifactsSource: config.compiledArtifactsSource,
            nodeId: persisted.nodeId,
          });
          if (restored.reference.kind === "runtime") releases.push(holdSessionAgent(restored));
          return restored;
        }
      }
      if (persisted.root) return defaultAgent;
      throw new Error(
        `Cannot restore child session "${sessionId}": agent "${persisted.reference.id}" is not available in this process.`,
        { cause: error },
      );
    }
  };

  const agentForSession = async (sessionId: string): Promise<SessionAgent> => {
    let agent = sessionAgents.get(sessionId);
    if (agent === undefined) {
      const record = await readRecord(sessionId);
      if (record?.retention === 0) sessionRetentions.set(sessionId, 0);
      const persisted = await readPersistedSessionAgent(sessionId);
      if (persisted === undefined) {
        if (record?.rootSessionId !== undefined && record.rootSessionId !== sessionId) {
          throw new Error(
            `Cannot restore child session "${sessionId}": its agent identity is unavailable.`,
          );
        }
      }
      agent =
        persisted === undefined
          ? await resolveDefaultAgent()
          : await resolvePersistedSessionAgent(sessionId, persisted);
      sessionAgents.set(sessionId, agent);
    }
    return agent;
  };

  const actorForSession = async (sessionId: string): Promise<FencedActorRuntime> =>
    actorForAgent(await agentForSession(sessionId));

  const channelAdapterOf = async (
    sessionId: string,
    record: Pick<SessionRecord, "harnessState"> | undefined,
  ) => {
    const serialized = asChannelSerialized(record?.harnessState?.[CHANNEL_CONTEXT_KEY_NAME]);
    if (serialized === undefined) return undefined;
    try {
      return deserializeRuntimeAdapter((await agentForSession(sessionId)).adapters, serialized);
    } catch {
      return undefined;
    }
  };

  const withRecordCursor = async <T>(
    sessionId: string,
    fn: (cursor: SessionStateCursor) => Promise<T>,
  ): Promise<T | undefined> => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await waitSliceIdle(sessionId);
      const record = await readRecord(sessionId);
      if (record === undefined) return undefined;
      const startFence = record.fence;
      const hydrated = await hydrateHarnessSession(storage, record);
      const sessionState = createDurableSessionState({ session: hydrated });
      const agent = await agentForSession(sessionId);
      const serializedContext: Record<string, unknown> = {
        ...joinSessionContext(record),
        [SESSION_AGENT_CONTEXT_KEY_NAME]: agent.reference,
        [SessionIdKey.name]: sessionId,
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
      if (!stateChanged && !contextChanged && chunks.length === 0) return result;
      const nextContext = splitSessionContext(cursor.serializedContext);
      let stale = false;
      const written = await casSessionRecord(storage, sessionId, (current) => {
        if (current === undefined) return { kind: "done", result: undefined };
        if (current.fence !== startFence) {
          stale = true;
          return { kind: "done", result: undefined };
        }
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
      if (stale) continue;
      if (written !== undefined && chunks.length > 0) await lines.drain(written);
      return result;
    }
    return undefined;
  };

  const settleIgnoredDelivery = async (
    sessionId: string,
    delivery: {
      readonly auth?: SessionAuthContext | null;
      readonly deliveryId: string;
      readonly source?: DeliverySource;
    },
  ): Promise<void> => {
    await enqueueSession(sessionId, async () => {
      await waitSliceIdle(sessionId);
      if (isRecordEnded(await readRecord(sessionId))) return;
      const agent = await agentForSession(sessionId);
      const runtimeIdentity = buildRuntimeIdentity(liveSessionAgent(agent));
      const container = new ContextContainer();
      container.set(SessionIdKey, sessionId);
      await contextStorage.run(container, async () =>
        withRecordCursor(sessionId, async (cursor) => {
          await cursor.advance((state) =>
            withSessionStateDelta(state, (target) =>
              commitSessionStep(
                target,
                (view) => {
                  const status = view.projection.view.deliveries[delivery.deliveryId]?.status;
                  if (status === "settled") return [];
                  const principal = deliveryPrincipalOf(delivery.auth);
                  const started = turnPosition(view.projection).sessionStarted;
                  return [
                    unchangedBy(
                      admitDeliveries(
                        [
                          {
                            deliveryId: delivery.deliveryId,
                            ignored: {},
                            ...(principal !== undefined && { principal }),
                            recorded: status !== undefined,
                            ...(delivery.source !== undefined && { source: delivery.source }),
                          },
                        ],
                        started ? {} : { start: { runtime: runtimeIdentity } },
                      ),
                      view.turn,
                    ),
                  ];
                },
                { origin: "own" },
              ),
            ),
          );
        }),
      );
    });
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
    wake: { readonly interrupted: boolean; readonly timedOut: boolean } = {
      interrupted: false,
      timedOut: false,
    },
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
        const waitResult = sessionTaskWaitResult(cursor, wake);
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

  const hasSteeredInput = (
    latest: SessionRecord | undefined,
    extraDelivery?: {
      readonly auth?: SessionAuthContext | null;
      readonly caller?: TurnCaller;
      readonly callerCallId?: string;
      readonly channelKind?: string;
      readonly payload: DeliverPayload;
      readonly principalPolicy?: HarnessStepInput["principalPolicy"];
      readonly turnPolicy?: HarnessStepInput["turnPolicy"];
    },
  ): boolean => {
    if (latest === undefined || isRecordEnded(latest)) return false;
    const latestProjection = storedProjection(latest.state);
    if (activeTurnIdOf(latestProjection) === undefined) return false;
    const paused = openInteractions(latestProjection.view).length > 0;
    const turn = {
      callerCallId: extraDelivery?.callerCallId ?? sessionCallers.get(latest.sessionId)?.callId,
      principal: principalOf(latest.auth?.current),
    };
    const steerOptions = { heldOnPerson: paused, paused };
    return (
      sessionView(latestProjection, latest.state).turn.queued?.message !== undefined ||
      (extraDelivery !== undefined &&
        extraDelivery.payload.message !== undefined &&
        isSteeringDelivery(
          {
            auth: extraDelivery.auth,
            ...(extraDelivery.caller !== undefined && { caller: extraDelivery.caller }),
            ...(extraDelivery.channelKind !== undefined && {
              deliveryMetadata: [{ channelKind: extraDelivery.channelKind }],
            }),
            payloads: [extraDelivery.payload],
            principalPolicy: extraDelivery.principalPolicy,
            turnPolicy: extraDelivery.turnPolicy,
          },
          turn,
          steerOptions,
        )) ||
      latest.pendingInputs.some((entry) => {
        if (entry.message === undefined) return false;
        const deliveryMetadata = (entry.deliveries ?? []).flatMap((delivery) => {
          const source = delivery.source;
          return source !== undefined && "channel" in source
            ? [{ channelKind: source.channel }]
            : [];
        });
        return isSteeringDelivery(
          {
            auth: entry.auth,
            payloads: [{ message: entry.message }],
            ...(deliveryMetadata.length > 0 && { deliveryMetadata }),
            principalPolicy: entry.principalPolicy,
            turnPolicy: entry.turnPolicy,
          },
          turn,
          steerOptions,
        );
      })
    );
  };

  const stopSteeredWaitedRuns = async (
    sessionId: string,
    latest: SessionRecord | undefined,
    extraDelivery?: {
      readonly auth?: SessionAuthContext | null;
      readonly caller?: TurnCaller;
      readonly callerCallId?: string;
      readonly channelKind?: string;
      readonly payload: DeliverPayload;
      readonly principalPolicy?: HarnessStepInput["principalPolicy"];
      readonly turnPolicy?: HarnessStepInput["turnPolicy"];
    },
  ): Promise<void> => {
    if (latest === undefined || isRecordEnded(latest)) return;
    if (!hasSteeredInput(latest, extraDelivery)) return;
    await Promise.all(
      waitedCallRuns({ sessionId, state: latest.state }).map((target) =>
        interruptWorkflowToolRun(target.run).catch(() => undefined),
      ),
    );
  };

  const drainWorkflowTasks = async (sessionId: string): Promise<void> => {
    const steered = hasSteeredInput(await readRecord(sessionId));
    const immediateResults = await enqueueSession(sessionId, async () => {
      if (isRecordEnded(await readRecord(sessionId))) return undefined;
      const results = await withRecordCursor(sessionId, async (cursor) => {
        const collected: RuntimeActionResult[] = [];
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
          collected.push(...dispatched.results);
        }
        collected.push(
          ...(await resolveOpenTaskTools(sessionId, cursor, {
            interrupted: steered,
            timedOut: false,
          })),
        );
        return collected;
      });
      await stopSteeredWaitedRuns(sessionId, await readRecord(sessionId));
      return results;
    });
    if (immediateResults !== undefined && immediateResults.length > 0) {
      await driveDeliver(sessionId, { runtimeActionResults: immediateResults });
    }
  };

  const notifyChildCaller = async (
    sessionId: string,
    lifecycle: "parked" | "terminal",
    settled: {
      readonly isError?: boolean;
      readonly cancelled?: boolean;
      readonly output: unknown;
      readonly usage?: import("#shared/token-usage.js").TokenUsage;
    },
  ): Promise<void> => {
    const caller = sessionCallers.get(sessionId);
    if (caller === undefined) return;
    sessionCallers.delete(sessionId);
    await deliverLocalChildResult(caller, lifecycle, sessionId, settled).catch(() => {});
  };

  const scheduleSessionWake = (sessionId: string, wakeAt: number | undefined): void => {
    if (wakeAt === undefined || disposed) return;
    sessionWakeCancels.get(sessionId)?.();
    sessionWakeCancels.set(
      sessionId,
      timers.schedule(wakeAt, () => {
        sessionWakeCancels.delete(sessionId);
        if (disposed) return;
        void driveActor(sessionId, (actor) => actor.wake(sessionId)).catch(() => {});
      }),
    );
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
      restartSessionIdleWindow(sessionId);
      await notifyChildCaller(sessionId, "parked", result.settledTurn ?? { output: "" });
      return;
    }
    if (result.cancelled === true) {
      restartSessionIdleWindow(sessionId);
      await notifyChildCaller(sessionId, "parked", { cancelled: true, output: undefined });
      return;
    }
    if (result.exit?.kind === "waiting" || result.exit?.kind === "idle") {
      await drainWorkflowTasks(sessionId);
      scheduleSessionWake(sessionId, result.wakeAt);
      return;
    }
    if (result.queuedOnly === true) {
      const wakeAt =
        result.wakeAt ??
        (await readRecord(sessionId).then((rec) =>
          rec === undefined || isRecordEnded(rec) ? undefined : alarmWakeAtOf(rec, false),
        ));
      scheduleSessionWake(sessionId, wakeAt);
    }
  };

  const driveActor = <T extends ActorDeliverResult | undefined>(
    sessionId: string,
    run: (actor: FencedActorRuntime) => Promise<T>,
  ): Promise<T> => {
    clearSessionIdleDeadline(sessionId);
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

  const deliverAndAwaitAccepted = async (
    sessionId: string,
    stepInput: HarnessStepInput,
    caller?: TurnCaller,
  ): Promise<boolean> => {
    let accepted = false;
    let resolveAccepted!: () => void;
    const acceptedSignal = new Promise<void>((resolve) => {
      resolveAccepted = resolve;
    });
    const drivePromise = driveDeliver(sessionId, stepInput, () => {
      if (caller !== undefined) sessionCallers.set(sessionId, caller);
      accepted = true;
      resolveAccepted();
    });
    void drivePromise.catch(() => {});
    await Promise.race([acceptedSignal, drivePromise.catch(() => {})]);
    return accepted;
  };

  const scheduleFutureWakes = async (): Promise<void> => {
    for (const key of await storage.list(SESSION_KEY_PREFIX)) {
      try {
        const entry = await storage.get(key);
        if (entry === undefined) continue;
        const record = parseSessionRecord(entry.value);
        if (isRecordEnded(record)) continue;
        const wakeAt = alarmWakeAtOf(record, false);
        if (wakeAt !== undefined && wakeAt > now()) {
          scheduleSessionWake(record.sessionId, wakeAt);
        }
        await adoptSessionDeadline(record.sessionId);
      } catch {
        continue;
      }
    }
  };

  const beginDurableRecovery = (): Promise<void> =>
    working(async () => {
      const due = await scanAlarmIndex(storage, now(), isRecordEnded, undefined, isLocalOwnerAlive);
      for (const sessionId of due) {
        void driveActor(sessionId, (actor) => actor.wake(sessionId)).catch(() => undefined);
      }
      await scheduleFutureWakes();
    }).catch(() => undefined);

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
      const latest = await readRecord(sessionId);
      const calls =
        latest?.state !== undefined ? storedProjection(latest.state).view.calls : undefined;
      const openResults =
        calls === undefined
          ? results
          : results.filter((entry) => calls[entry.callId]?.status !== "settled");
      if (applied && openResults.length === 0 && !isRecordEnded(latest)) {
        wakeForTasks = taskPauseWake(readTaskTable(latest!.state), false) !== undefined;
      }
      return { results: openResults, wakeForTasks };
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
    await recoveryScan;
    await adoptStored(sessionId);
    await adoptSessionDeadline(sessionId);

    if (identified.kind === "emit-data") {
      return (await emitOutOfBandData(lines, sessionId, identified.data)) === "appended"
        ? activeCommandResult(identified, sessionId)
        : inactiveCommandResult(identified);
    }

    if (identified.kind === "send") {
      const activeCallerCallId = sessionCallers.get(sessionId)?.callId;
      if (identified.idempotencyKey !== undefined) {
        let keys = admittedIdempotencyKeys.get(sessionId);
        if (keys?.has(identified.idempotencyKey)) {
          return activeCommandResult(identified, sessionId);
        }
        if (keys === undefined) admittedIdempotencyKeys.set(sessionId, (keys = new Set()));
        keys.add(identified.idempotencyKey);
      }
      const deliveryId = identified.delivery?.deliveryId;
      let sendCommand: Extract<SessionCommand, { readonly kind: "send" }> = identified;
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
          ...(sendCommand.auth !== undefined && { auth: sendCommand.auth }),
          ...(sendCommand.delivery !== undefined && {
            deliveryMetadata: [{ ...sendCommand.delivery, payloadIndex: 0 }],
          }),
          kind: "deliver",
          payloads: [sendCommand.payload],
          ...(sendCommand.principalPolicy !== undefined && {
            principalPolicy: sendCommand.principalPolicy,
          }),
          ...(sendCommand.turnPolicy !== undefined && {
            turnPolicy: sendCommand.turnPolicy,
          }),
        };
        const ingested = await enqueueSession(sessionId, async () => {
          await waitSliceIdle(sessionId);
          return await withRecordCursor(sessionId, (cursor) =>
            cursor.advance((state) =>
              ingestDelivery({
                ...state,
                delivery: deliveryHook,
                turn: {
                  callerCallId: activeCallerCallId,
                  principal: principalOf(currentRecord?.auth?.current),
                },
              }),
            ),
          );
        });
        if (ingested?.kind === "consumed") {
          return activeCommandResult(sendCommand as TCommand, sessionId);
        }
        if (ingested?.kind === "cancel-turn") {
          const actor = await actorForSession(sessionId);
          await working(async () => {
            await trackSlice(sessionId, () => actor.cancel(sessionId));
            await enqueueSession(sessionId, async () => {
              await waitSliceIdle(sessionId);
              if (isRecordEnded(await readRecord(sessionId))) return;
              await withRecordCursor(sessionId, (cursor) =>
                cancelWorkingTasks(cursor, "turn-cancelled", { turnCalls: true }),
              );
            });
          });
          return activeCommandResult(sendCommand as TCommand, sessionId);
        }
        if (ingested?.kind === "steer" && ingested.context.length > 0) {
          const existingContext = sendCommand.payload.context ?? [];
          sendCommand = {
            ...sendCommand,
            payload: {
              ...sendCommand.payload,
              context: [...existingContext, ingested.context],
            },
          };
        }
      }
      const pendingHistory = pendingHistories.get(sessionId);
      const payloadWithHistory: DeliverPayload =
        pendingHistory !== undefined &&
        (sendCommand.payload.history === undefined || sendCommand.payload.history.length === 0)
          ? { ...sendCommand.payload, history: pendingHistory }
          : sendCommand.payload;
      const source: DeliverySource | undefined =
        sendCommand.delivery?.channelKind !== undefined ||
        sendCommand.delivery?.hook !== undefined ||
        sendCommand.schedule?.definition !== undefined
          ? {
              channel: sendCommand.delivery?.channelKind ?? "http",
              ...(sendCommand.delivery?.hook !== undefined && {
                hook: sendCommand.delivery.hook,
              }),
              ...(sendCommand.schedule?.definition !== undefined && {
                scheduleId: sendCommand.schedule.definition,
              }),
            }
          : undefined;
      const adapter =
        sendCommand.reply === true ? undefined : await channelAdapterOf(sessionId, currentRecord);
      const continuationToken =
        sessionContinuations.get(sessionId) ?? currentRecord?.continuationToken;
      const preparedDelivery =
        adapter === undefined
          ? { input: payloadWithHistory }
          : await prepareChannelDelivery(adapter, payloadWithHistory, {
              auth: sendCommand.auth,
              continuationToken,
              sessionId,
            });
      if (preparedDelivery === undefined) {
        if (deliveryId !== undefined) {
          await working(() =>
            settleIgnoredDelivery(sessionId, { auth: sendCommand.auth, deliveryId, source }),
          );
        }
        return activeCommandResult(sendCommand as TCommand, sessionId);
      }
      const statePatch = "statePatch" in preparedDelivery ? preparedDelivery.statePatch : undefined;
      const stepInput = buildStepInput(preparedDelivery.input, {
        auth: sendCommand.auth,
        deliveryId,
        includeEmptyDelivery: true,
        includeHistory: true,
        principalPolicy: sendCommand.principalPolicy,
        source,
        steeredBy: sendCommand.steeredBy,
        turnPolicy: sendCommand.turnPolicy,
      });
      if (
        (sendCommand.turnPolicy ?? "steer") === "steer" &&
        sendCommand.payload.message !== undefined
      ) {
        await enqueueSession(sessionId, async () => {
          await stopSteeredWaitedRuns(sessionId, await readRecord(sessionId), {
            auth: stepInput.auth,
            caller: sendCommand.caller,
            callerCallId: activeCallerCallId,
            channelKind: sendCommand.delivery?.channelKind,
            payload: sendCommand.payload,
            principalPolicy: stepInput.principalPolicy,
            turnPolicy: stepInput.turnPolicy,
          });
        });
      }
      await enqueueSession(sessionId, async () => {
        await mergeChannelStatePatch(sessionId, statePatch);
        clearSessionIdleDeadline(sessionId);
      });
      const accepted = await deliverAndAwaitAccepted(sessionId, stepInput, identified.caller);
      if (accepted) {
        pendingHistories.delete(sessionId);
      } else {
        armSessionIdleDeadline(sessionId);
      }
      return activeCommandResult(sendCommand as TCommand, sessionId);
    }

    const actor = await actorForSession(sessionId);
    if (identified.kind === "cancel") {
      await working(async () => {
        let matched = false;
        await trackSlice(sessionId, () =>
          actor.cancel(sessionId, {
            onMatch: () => {
              matched = true;
            },
            turnId: identified.turnId,
          }),
        );
        const control = controlDeliveryOf(identified);
        await enqueueSession(sessionId, async () => {
          await waitSliceIdle(sessionId);
          if (isRecordEnded(await readRecord(sessionId))) return;
          await withRecordCursor(sessionId, async (cursor) => {
            if (matched) {
              await cancelWorkingTasks(cursor, "turn-cancelled", { turnCalls: true });
            }
            await cursor.advance((state) =>
              withSessionStateDelta(state, (target) =>
                commitSessionStep(
                  target,
                  (view) => [
                    unchangedBy(
                      settleControl({
                        control,
                        outcome: matched ? "applied" : "ignored",
                        source: "cancel",
                      }),
                      view.turn,
                    ),
                  ],
                  { origin: "own" },
                ),
              ),
            );
          });
        });
        if (matched) restartSessionIdleWindow(sessionId);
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
        const authSessionId = extractSessionIdFromAuthHookToken(token);
        const sessionId =
          authSessionId !== undefined
            ? isRecordEnded(await readRecord(authSessionId))
              ? undefined
              : authSessionId
            : await resolveActiveSessionId(logicalSessionInboxToken(token) ?? token);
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
    liveLocalOwnerIds.delete(ownerId);
    disposeAbort.abort();
    const graceMs = options.disposeGraceMs ?? 5_000;
    await runs.stopAll("The in-process host is stopping.");
    const drained = await waitGrace(graceMs);
    hookMailbox.closeAll();
    if (!drained && sessionDrives.size > 0) {
      await Promise.allSettled(
        [...sessionDrives.keys()].map(async (sid) => {
          const agent = sessionAgents.get(sid);
          const actor = agent === undefined ? undefined : actorCache.get(agent);
          if (actor !== undefined) {
            await actor.cancel(sid).catch(() => {});
          }
        }),
      );
      const settleMs = Math.min(graceMs, 1_000);
      await Promise.race([
        Promise.allSettled(sessionDrives.values()),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, settleMs);
          timer.unref?.();
        }),
      ]);
    } else {
      await Promise.allSettled(sessionDrives.values());
    }
    try {
      await Promise.all([...expirations.values()].map((expire) => expire()));
    } finally {
      await baseLifecycle.close().catch(() => {});
      for (const token of sessionStubTokens.values()) toolStubs.close(token);
      sessionStubTokens.clear();
      sessionWakeCancels.clear();
      sessionIdle.clear();
      admittedIdempotencyKeys.clear();
      pendingHistories.clear();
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

  const buildInitialSessionRecord = (
    agent: SessionAgent,
    sessionId: string,
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): SessionRecord => {
    const parentSession = entry.serializedContext[ParentSessionKey.name] as
      | { readonly rootSessionId?: string; readonly sessionId?: string }
      | undefined;
    const rootSessionId = parentSession?.rootSessionId ?? parentSession?.sessionId;
    const schedule = readSerializedSessionSchedule(entry.serializedContext);
    const serializedContext = isUnattendedTurn(schedule)
      ? {
          ...entry.serializedContext,
          [CapabilitiesKey.name]: turnCapabilities(
            entry.serializedContext[CapabilitiesKey.name] as
              | import("#shared/session-types.js").SessionCapabilities
              | undefined,
            schedule,
          ),
        }
      : entry.serializedContext;
    return {
      ...createInitialSessionRecord(sessionId, now(), {
        actorName: agent.name,
        ...(rootSessionId !== undefined && { rootSessionId }),
      }),
      ...splitSessionContext(serializedContext),
      ...(entry.input.outputSchema !== undefined && {
        outputSchema: entry.input.outputSchema,
      }),
      ...(entry.retention !== undefined && { retention: entry.retention }),
    };
  };

  const persistSessionAgent = async (
    sessionId: string,
    agent: SessionAgent,
    root: boolean,
  ): Promise<void> => {
    const payload = JSON.stringify({
      ...(agent.nodeId !== undefined && { nodeId: agent.nodeId }),
      reference: agent.reference,
      root,
    } satisfies PersistedSessionAgent);
    await storage.cas(sessionAgentStorageKey(sessionId), null, payload);
  };

  const writeInitialSessionRecord = async (
    agent: SessionAgent,
    sessionId: string,
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
    root: boolean,
  ): Promise<void> => {
    await persistSessionAgent(sessionId, agent, root);
    const written = await casSessionRecord(storage, sessionId, (existing) =>
      existing !== undefined
        ? { kind: "done", result: false }
        : {
            kind: "write",
            record: buildInitialSessionRecord(agent, sessionId, entry),
            result: true,
          },
    );
    if (!written) await storage.delete(sessionAgentStorageKey(sessionId)).catch(() => {});
  };

  const seedSession = async (
    agent: SessionAgent,
    sessionId: string,
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
    attributes: Readonly<Record<string, string>>,
    continuationToken: string | undefined,
    preseeded = false,
    root = true,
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
    const rawStubs = entry.serializedContext[ToolStubsKey.name] as StubScope | undefined;
    if (rawStubs !== undefined && toolStubs.open(rawStubs, sessionId)) {
      sessionStubTokens.set(sessionId, rawStubs.token);
    }
    if (!preseeded) {
      await writeInitialSessionRecord(agent, sessionId, entry, root);
    }
    const sessionTimeoutMs = entry.sessionTimeoutMs;
    if (typeof sessionTimeoutMs === "number" && sessionTimeoutMs > 0) {
      sessionIdle.set(sessionId, {
        deadline: now() + sessionTimeoutMs,
        generation: sessionIdle.get(sessionId)?.generation ?? 0,
        timeoutMs: sessionTimeoutMs,
      });
    } else {
      sessionIdle.delete(sessionId);
    }
    await persistSessionDeadline(
      sessionId,
      typeof sessionTimeoutMs === "number" && sessionTimeoutMs > 0 ? sessionTimeoutMs : false,
      sessionIdle.get(sessionId)?.deadline,
    );
  };

  const prewarmSession = async (sessionId: string) => ({
    status: ((await resolveActiveSessionId(sessionCommandHookToken(sessionId))) !== undefined
      ? "ready"
      : "no_active_session") as "ready" | "no_active_session",
  });

  const streamReaders = createSessionStreamReaders(adoptStored);

  const runtimeFor = createCachedRuntimeFactory<LocalRuntime>((cfg) => {
    const isRoot = cfg === config;
    if (cfg.agent?.reference.kind === "runtime") releases.push(holdSessionAgent(cfg.agent));
    return {
      async createSession(input: RunInput): Promise<RunHandle> {
        const prepared = await prepareInitialEntry(cfg, input);
        const sessionId = `session_${createUlid()}`;
        let preseeded = false;
        let finishSeeding: (() => void) | undefined;
        try {
          if (input.continuationToken !== undefined) {
            await writeInitialSessionRecord(prepared.agent, sessionId, prepared.entry, isRoot);
            preseeded = true;
            const seeding = new Promise<void>((resolve) => {
              finishSeeding = resolve;
            });
            seedingSessions.set(sessionId, seeding);
            const claim = await claimContinuation(input.continuationToken, sessionId);
            if (!claim.claimed) {
              seedingSessions.delete(sessionId);
              finishSeeding?.();
              finishSeeding = undefined;
              await storage.delete(sessionStorageKey(sessionId)).catch(() => {});
              await storage.delete(sessionAgentStorageKey(sessionId)).catch(() => {});
              await seedingSessions.get(claim.holder);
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
            preseeded,
            isRoot,
          );
        } finally {
          seedingSessions.delete(sessionId);
          finishSeeding?.();
        }
        if (prepared.entry.idempotencyKey !== undefined) {
          admittedIdempotencyKeys.set(sessionId, new Set([prepared.entry.idempotencyKey]));
        }
        const deliveryId = prepared.input.delivery?.deliveryId;
        const source: DeliverySource | undefined =
          prepared.input.delivery?.channelKind !== undefined ||
          prepared.input.delivery?.hook !== undefined ||
          prepared.input.schedule?.definition !== undefined
            ? {
                channel: prepared.input.delivery?.channelKind ?? "http",
                ...(prepared.input.delivery?.hook !== undefined && {
                  hook: prepared.input.delivery.hook,
                }),
                ...(prepared.input.schedule?.definition !== undefined && {
                  scheduleId: prepared.input.schedule.definition,
                }),
              }
            : undefined;
        const preparedDelivery = await prepareChannelDelivery(
          prepared.input.adapter,
          prepared.input.input as DeliverPayload,
          {
            auth: prepared.input.auth,
            continuationToken: input.continuationToken,
            sessionId,
          },
        );
        const stepInput =
          preparedDelivery === undefined
            ? undefined
            : buildStepInput(preparedDelivery.input, {
                auth: prepared.input.auth,
                deliveryId,
                includeEmptyDelivery: false,
                includeHistory: true,
                source,
              });
        if (stepInput?.deliveries !== undefined) {
          await mergeChannelStatePatch(sessionId, preparedDelivery?.statePatch);
          await deliverAndAwaitAccepted(sessionId, stepInput);
        } else {
          if (preparedDelivery === undefined && deliveryId !== undefined) {
            await working(() =>
              settleIgnoredDelivery(sessionId, {
                auth: prepared.input.auth,
                deliveryId,
                source,
              }),
            );
          }
          if (
            prepared.entry.input.history !== undefined &&
            prepared.entry.input.history.length > 0
          ) {
            pendingHistories.set(sessionId, prepared.entry.input.history);
          }
        }
        restartSessionIdleWindow(sessionId);
        let events: ReadableStream | undefined;
        return {
          sessionId,
          ...(deliveryId !== undefined && { deliveryId }),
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

  const runtime = runtimeFor(config);
  recoveryScan = beginDurableRecovery();
  return runtime;
}
