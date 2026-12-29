import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import { CHANNEL_SENTINEL, type CompiledChannel } from "#channel/compiled-channel.js";
import type {
  DeliverPayload,
  DispatchContinuationInput,
  DispatchSessionInput,
  LineStreamOptions,
  PrincipalPolicy,
  RunHandle,
  RunInput,
  Runtime,
  SessionAuthContext,
  SessionCommand,
  SessionCommandResult,
  SessionStreamOptions,
} from "#channel/types.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import { contextStorage } from "#context/container.js";
import { mergeCoreHost } from "#context/core-host.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import {
  AuthKey,
  ContinuationTokenKey,
  InitiatorAuthKey,
  SessionIdKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { isSignInCallbackToken } from "#execution/callback-hook-tokens.js";
import {
  buildSessionAttributes,
  buildSubagentRootAttributes,
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_STREAM_VERSION_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
  readParentLineage,
} from "#execution/eve-workflow-attributes.js";
import { registerHost, resumeRoutedHook, type HostedRoute } from "#execution/hosts.js";
import {
  resolveRemoteAgentStreamHeaders,
  respondToRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import { readHitlState } from "#harness/hitl/index.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { routeDeliverPayload } from "#subagents/hitl-proxy.js";
import type { WorkflowToolRunControlMessage } from "#execution/tools/workflow/messages.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import {
  SESSION_AGENT_ATTRIBUTE,
  scopeRuntimeContinuations,
  unscopeContinuationToken,
} from "#execution/request-agent.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  readBundledCompiledArtifacts,
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { runtimeNodeId, type SessionAgent } from "#execution/session/session-agent.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import type { ToolStubHost } from "#execution/tool-stub-host.js";
import { recordRemoteChildBinding, type RemoteChildBinding } from "#execution/child-binding.js";
import {
  formatSupersededTasksContext,
  tasksAwaitingPerson,
} from "#execution/tools/workflow/continuation-state.js";
import { promptQueueHead } from "#protocol/session-projection/reader.js";
import { unsettledResponseInteractionIds } from "#protocol/session-projection/task-requests.js";
import { readAnswerText } from "#shared/input-text.js";
import { answerFromText } from "#shared/resolve-text.js";
import { defined } from "#harness/facts.js";
import { samePrincipal } from "#harness/hitl/sign-ins.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import type {
  AuthorizationCallbackInput,
  HarnessStepInput,
  SubmittedAnswer,
} from "#harness/types.js";
import { isSessionEnded, resolveProcessCodeRevision } from "#hosts/fenced/actor-shared.js";
import {
  activeTurnOf,
  createInitialSessionRecord,
  isSessionLeaseActive,
  splitSessionContext,
  type ChannelBindingRecord,
  type ChannelDeliveryMeta,
} from "#hosts/fenced/session-record.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import {
  buildChannelAdapterCtx,
  ChannelNotRegisteredError,
  createActorChannelHost,
  type RuntimeChannelRegistry,
} from "#hosts/runtime/channel-dispatch.js";
import { userPartsOf } from "#hosts/runtime/delivery.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import { extractSessionIdFromAuthHookToken } from "#hosts/runtime/oauth-callback.js";
import {
  createRuntimeStepLifecycle,
  DEFERRED_PREWARM_DATA_KEY,
  DELETED_USER_STATE_KEYS_STATE_KEY,
  INITIAL_HISTORY_STATE_KEY,
  resolveInstalledEveVersion,
  SUBAGENT_RUNTIME_TARGET_STATE_KEY,
  type DeferredCustomDataPayload,
  type RuntimeStepLifecycle,
} from "#hosts/runtime/step-lifecycle.js";
import { createInflightTracker } from "#hosts/runtime/strategy-shared.js";
import { subagentAdapter, workflowCallbacks, workflowRuns } from "#hosts/runtime/workflow-host.js";
import { resolvePreDeliverPrincipal } from "#kernel/principal.js";
import { relayedInteractionEvents } from "#execution/hitl/interaction-relay.js";
import { postSessionCallbackRequest } from "#execution/session-callback-request.js";
import { toImportedHistoryMessages } from "#internal/session-history.js";
import { parseSessionCallback } from "#channel/session-callback.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import { isLiveProgress } from "#protocol/session-events/envelope.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import {
  failure as turnFailure,
  reply,
  replyText,
} from "#protocol/session-projection/ui-selectors.js";
import { isSubagentAdapterState, SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import { answersDeliveryId } from "#shared/answers-delivery-id.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import { isObject } from "#shared/guards.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";
import { isRunInactive, isRunTargetGone } from "#shared/run-errors.js";
import {
  isSessionCommandHookToken,
  logicalSessionToken,
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { deriveEveWorldActorQueueNamespace } from "./queue-namespace.js";
import {
  ContinuationAliasConflictError,
  createRunIo,
  httpQueueHandler,
  mintWorldRunId,
  queuePrefixOf,
  registerWorldQueueHandler,
  requireFencedWorld,
  type CreateSessionOptions,
  type ExternalHookPayloadDecoder,
  type RunIo,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import type { WorldPort } from "./world-port.js";
import { resolveInstalledOrDefaultWorld, resolveOpenEventsChannel } from "./world-resolve.js";
import { isWakeInput, type WorldQueueMeta } from "./world-actor.js";
import { createWorldAgentRuntime, type WorldAgentRuntime } from "./world-subagents.js";
import {
  createWorldActorInboxRoute,
  createWorldWorkflowToolContinuationDriver,
  parseWorldActorInboxAddress,
} from "./world-workflow-tools.js";
export {
  createDualHostedRuntime,
  type DualHostedRuntime,
  type DualHostedRuntimeOptions,
} from "./dual-hosted-runtime.js";

const log = createLogger("execution.hosted-world-actor");

const CONTINUATION_START_ATTEMPTS = 3;
const DEFAULT_SESSION_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_CHILD_RUNTIMES = 64;
const MAX_QUEUE_DELAY_SECONDS = 23 * 60 * 60;
const RESERVED_LEGACY_SESSION_ALIAS_PREFIX = "legacy-session:";
const RESET_WAIT_TIMEOUT_MS = 10_000;
const RETENTION_ATTRIBUTE = "$retention";
const SUBAGENT_ATTRIBUTE = "$eve.subagent";
export const MAX_SESSION_OWNER_CACHE = 4_096;
const NON_EVENT_ADAPTER_KEYS = new Set([
  "kind",
  "deliver",
  "state",
  "onSessionTimeout",
  "turnPolicy",
  "uploadPolicy",
]);

export function rememberLru<V>(map: Map<string, V>, key: string, value: V, maxSize: number): V {
  map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return value;
}

export function assertAllowedContinuationToken(token: string | undefined): void {
  if (token !== undefined && token.startsWith(RESERVED_LEGACY_SESSION_ALIAS_PREFIX)) {
    throw new Error(
      `Continuation tokens starting with "${RESERVED_LEGACY_SESSION_ALIAS_PREFIX}" are reserved.`,
    );
  }
}

type OpenEventsChannel = (runId: string) => (() => void) | undefined;
type WaitUntilFn = (promise: Promise<unknown>) => void;

export interface HostedWorldActorRuntimeOptions {
  readonly agent?: SessionAgent;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly autoRegisterQueueHandler?: boolean;
  readonly callbackBaseUrl?: string;
  readonly codeRevision?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: string;
  readonly now?: () => number;
  readonly maxStepsPerSlice?: number;
  readonly observedRevision?: () => string | undefined;
  readonly onCodeUpgraded?: (sessionId: string, targetRevision: string) => void;
  readonly openEventsChannel?: OpenEventsChannel;
  readonly queueConsumerGroup?: string;
  readonly queueNamespace?: string;
  readonly recordRemoteBinding?: (parentSessionId: string, binding: JsonObject) => Promise<void>;
  readonly runInRequest?: boolean;
  readonly startWorkflowToolRun?: StartWorkflowToolRun;
  readonly toolStubHost?: ToolStubHost;
  readonly waitUntil?: WaitUntilFn;
  readonly world?: WorldPort;
}

export interface HostedWorldActorRuntime extends Runtime {
  checkCodeUpgrade(sessionId: string, targetRevision: string): Promise<"upgraded" | "retained">;
  close(): Promise<void>;
  endSession(sessionId: string, reason?: string): Promise<void>;
  deliverAuthorizationCallback(
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ): Promise<boolean>;
  handleQueueMessage(message: unknown, meta?: WorldQueueMeta): Promise<unknown>;
  handleQueueRequest(request: Request): Promise<Response>;
  idle(): Promise<void>;
  registerQueueHandler(): Promise<boolean>;
  stepsRunning(sessionId: string): number;
}

export interface IgnoredSiblingDelivery {
  readonly deliveryId: string;
  readonly principal?: Principal;
  readonly source?: DeliverySource;
}

interface TrackedSiblingBatch {
  cancelled: boolean;
  readonly deliveries: readonly IgnoredSiblingDelivery[];
}

const siblingDeliveriesByCommand = new WeakMap<object, TrackedSiblingBatch>();

export function trackSiblingDeliveries(
  command: object,
  deliveries: readonly IgnoredSiblingDelivery[],
): { readonly cancelled: () => boolean } {
  const entry: TrackedSiblingBatch = { cancelled: false, deliveries };
  siblingDeliveriesByCommand.set(command, entry);
  return { cancelled: () => entry.cancelled };
}

function hasDeliverableParentContent(payload: DeliverPayload | undefined): boolean {
  if (payload === undefined) return false;
  return (
    payload.message !== undefined ||
    (payload.answers !== undefined && payload.answers.length > 0) ||
    (payload.context !== undefined && payload.context.length > 0) ||
    (payload.history !== undefined && payload.history.length > 0)
  );
}

const SESSION_COMMAND_PREFIX = "eve:session:";
const SESSION_COMMAND_SUFFIX = ":inbox";

function sessionIdFromCommandHookToken(token: string): string | undefined {
  return isSessionCommandHookToken(token)
    ? token.slice(SESSION_COMMAND_PREFIX.length, token.length - SESSION_COMMAND_SUFFIX.length)
    : undefined;
}

interface PersistedSubagentRuntimeTarget {
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: string;
}

function isPersistedDynamicSubagentConfig(value: unknown): value is DynamicSubagentAgentConfig {
  return (
    isObject(value) &&
    typeof value.description === "string" &&
    isObject(value.model) &&
    typeof value.model.id === "string"
  );
}

function readPersistedSubagentTarget(value: unknown): PersistedSubagentRuntimeTarget | undefined {
  if (!isObject(value)) return undefined;
  const nodeId =
    typeof value.nodeId === "string" &&
    value.nodeId.length > 0 &&
    value.nodeId !== ROOT_RUNTIME_AGENT_NODE_ID
      ? value.nodeId
      : undefined;
  const dynamicSubagentAgentConfig = isPersistedDynamicSubagentConfig(
    value.dynamicSubagentAgentConfig,
  )
    ? value.dynamicSubagentAgentConfig
    : undefined;
  const agentSessionRuntimeOverrides = isObject(value.agentSessionRuntimeOverrides)
    ? (value.agentSessionRuntimeOverrides as AgentSessionRuntimeOverrides)
    : undefined;
  if (
    nodeId === undefined &&
    dynamicSubagentAgentConfig === undefined &&
    agentSessionRuntimeOverrides === undefined
  ) {
    return undefined;
  }
  return {
    ...(agentSessionRuntimeOverrides !== undefined && { agentSessionRuntimeOverrides }),
    ...(dynamicSubagentAgentConfig !== undefined && { dynamicSubagentAgentConfig }),
    ...(nodeId !== undefined && { nodeId }),
  };
}

function isKnownIdempotencyKey(
  record: WorldSessionRecord | undefined,
  idempotencyKey: string,
): boolean {
  if (record === undefined) return false;
  const ik = `ik:${idempotencyKey}`;
  return (
    record.deliveredIds?.includes(ik) === true ||
    record.pendingInputs.some((entry) => entry.idempotencyKey === idempotencyKey)
  );
}

interface InitializedHostedActor {
  readonly actor: WorldAgentRuntime;
  readonly agent: SessionAgent;
  readonly deliverAuthCallback: (
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ) => Promise<boolean>;
  readonly handleQueueMessage: (message: unknown, meta?: WorldQueueMeta) => Promise<unknown>;
  readonly inboxRoute: HostedRoute;
  readonly io: RunIo;
  readonly lifecycle: RuntimeStepLifecycle;
  readonly prefix: string;
  readonly queueHandler: (request: Request) => Promise<Response>;
  readonly queueNamespace: string;
  readonly registerAdHocAdapter: (key: string, adapter: ChannelAdapter) => void;
  readonly registry: RuntimeChannelRegistry;
  readonly releaseWorld?: () => Promise<void>;
  readonly sessionTimeoutMs?: number;
  readonly world: WorldPort;
  readonly worldAgentKey: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isRecordOverdueForTimeout(record: WorldSessionRecord | undefined, ts: number): boolean {
  if (record === undefined || isSessionEnded(record)) return false;
  if (record.idleTimeoutAt === undefined || ts < record.idleTimeoutAt) return false;
  if (
    record.hasRunnableWork === true ||
    record.pendingInputs.length > 0 ||
    (record.pendingControls?.length ?? 0) > 0
  ) {
    return false;
  }
  if (activeTurnOf(record.state) !== undefined) return false;
  const projection = storedProjection(record.state);
  if (openInteractions(projection.view).length > 0) return false;
  return true;
}

async function endSessionAndWait(
  actor: WorldAgentRuntime,
  sessionId: string,
  reason?: string,
  deliveryId?: string,
): Promise<void> {
  const result = await actor.end(
    sessionId,
    reason,
    deliveryId !== undefined ? { deliveryId } : undefined,
  );
  if (result.queuedOnly !== true) return;
  const deadline = Date.now() + RESET_WAIT_TIMEOUT_MS;
  let delayMs = 25;
  while (Date.now() < deadline) {
    try {
      const record = await actor.getRecord(sessionId);
      if (record === undefined || isSessionEnded(record)) return;
    } catch (error) {
      if (isRunTargetGone(error) || isRunInactive(error)) return;
      throw error;
    }
    await sleep(Math.min(delayMs, Math.max(1, deadline - Date.now())));
    delayMs = Math.min(delayMs * 2, 100);
  }
}

async function isZeroRetentionEndedRun(world: WorldPort, sessionId: string): Promise<boolean> {
  const run = await world.runs.get(sessionId, { resolveData: "none" }).catch(() => undefined);
  if (run === undefined) return false;
  const status = (run as { readonly status?: string }).status;
  const attrs = (run as { readonly attributes?: Readonly<Record<string, string | undefined>> })
    .attributes;
  return (
    attrs?.[RETENTION_ATTRIBUTE] === "0" &&
    (status === "completed" || status === "failed" || status === "cancelled")
  );
}

function sessionExpiredError(sessionId: string): Error {
  return Object.assign(new Error(`Session "${sessionId}" history is no longer available.`), {
    name: "RunExpiredError",
  });
}

async function readLiveSession(
  actor: WorldAgentRuntime,
  world: WorldPort,
  sessionId: string,
  now: () => number,
): Promise<
  | { readonly live: false }
  | { readonly live: true; readonly record: WorldSessionRecord | undefined }
> {
  try {
    const runId = await actor.runIdOf(sessionId);
    if (runId === undefined) return { live: false };
    let record = await actor.getRecord(sessionId);
    if (record !== undefined && isSessionEnded(record)) return { live: false };
    if (isRecordOverdueForTimeout(record, now())) {
      const isNew = storedProjection(record!.state).view.session.status === "new";
      if (isNew) {
        await endSessionAndWait(actor, sessionId, "session_timeout").catch(() => undefined);
      } else {
        await actor.wake(sessionId).catch(() => undefined);
      }
      record = await actor.getRecord(sessionId).catch(() => undefined);
      if (record === undefined || isSessionEnded(record)) return { live: false };
    }
    return { live: true, record };
  } catch (error) {
    if (
      isRunTargetGone(error) ||
      isRunInactive(error) ||
      (await isZeroRetentionEndedRun(world, sessionId))
    ) {
      return { live: false };
    }
    throw error;
  }
}

const VERCEL_REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

function readVercelRequestWaitUntil(): WaitUntilFn | undefined {
  const holder = Reflect.get(globalThis, VERCEL_REQUEST_CONTEXT);
  if (!isObject(holder) || typeof holder.get !== "function") return undefined;
  const ctx = holder.get();
  if (!isObject(ctx) || typeof ctx.waitUntil !== "function") return undefined;
  return (promise) => (ctx.waitUntil as WaitUntilFn)(promise);
}

const defaultStartWorkflowToolRun: StartWorkflowToolRun = (input) =>
  workflowRuns.startWorkflowToolRun(input);

function hasAdapterEventHandlers(adapter: ChannelAdapter): boolean {
  for (const [key, value] of Object.entries(adapter)) {
    if (!NON_EVENT_ADAPTER_KEYS.has(key) && typeof value === "function") return true;
  }
  return false;
}

function wrapCompiledAdapter(adapter: ChannelAdapter): CompiledChannel<any, any, any> {
  return {
    __kind: CHANNEL_SENTINEL,
    adapter,
    routes: [],
  };
}

function callerFromChannelState(
  state: Record<string, unknown>,
): import("#channel/types.js").TurnCaller | undefined {
  if (state.__eveCallback != null) {
    const parsed = parseSessionCallback(state.__eveCallback);
    if (parsed.ok) {
      return {
        callId: parsed.callback.callId,
        replyTo: {
          kind: "callback",
          token: parsed.callback.token,
          url: parsed.callback.url,
        },
        subagentName: parsed.callback.subagentName,
      };
    }
  }
  if (!isSubagentAdapterState(state)) return undefined;
  return {
    callId: state.callId,
    ...(typeof state.replyId === "string" && { replyId: state.replyId }),
    replyTo: { kind: "hook", token: state.parentContinuationToken },
    subagentName: state.subagentName,
  };
}

async function relayHostedSubagentInteraction(
  event: SessionEvent,
  ctx: Parameters<NonNullable<ChannelAdapter["interaction.opened"]>>[1],
): Promise<void> {
  if (isSubagentAdapterState(ctx.state)) {
    const handler = subagentAdapter[event.type as "interaction.opened"];
    await handler?.(event as never, ctx);
    return;
  }
  if (ctx.view === undefined) return;
  const state = ctx.state;
  if (!isObject(state) || state.__eveCallback == null) return;
  if (state.__eveEarlierCallerProtocol != null) return;
  const parsed = parseSessionCallback(state.__eveCallback);
  if (!parsed.ok) return;
  const childSessionId = ctx.ctx.require(SessionIdKey);
  const relayed = relayedInteractionEvents(ctx.view, event, childSessionId);
  if (relayed.length === 0) return;
  const body = {
    callId: parsed.callback.callId,
    childSessionId,
    events: relayed,
    kind: "subagent-interaction" as const,
    subagentName: parsed.callback.subagentName,
    ...(relayed.some(
      (fact) => fact.type === "interaction.opened" && fact.data.request.kind !== "sign-in",
    ) && {
      route: {
        childContinuationToken:
          ctx.ctx.get(ContinuationTokenKey) ?? sessionCommandHookToken(childSessionId),
        inputSource: ctx.inputSource ?? "session",
      },
    }),
  };
  const response = await postSessionCallbackRequest({ body, url: parsed.callback.url });
  if (!response.ok) {
    throw new Error(`Remote input callback failed with HTTP ${response.status}.`);
  }
}

function createHostedSubagentAdapter(): ChannelAdapter {
  return {
    ...subagentAdapter,
    async "interaction.opened"(event, ctx) {
      await relayHostedSubagentInteraction(event, ctx);
    },
    async "interaction.settled"(event, ctx) {
      await relayHostedSubagentInteraction(event, ctx);
    },
    async "response.admitted"(event, ctx) {
      await relayHostedSubagentInteraction(event, ctx);
    },
    async "response.settled"(event, ctx) {
      await relayHostedSubagentInteraction(event, ctx);
    },
    async "turn.settled"(event, ctx) {
      const caller = callerFromChannelState(ctx.state);
      if (caller === undefined || ctx.view === undefined) return;
      const sessionId = ctx.ctx.require(SessionIdKey);
      const lifecycle = ctx.view.session.status === "ended" ? "terminal" : "parked";
      if (event.data.outcome === "cancelled") {
        await workflowCallbacks.notifyCancelledTaskCaller({
          caller,
          lifecycle,
          sessionId,
        });
        return;
      }
      if (event.data.outcome === "failed") {
        const err = turnFailure(ctx.view, event.data.turnId);
        await workflowCallbacks.notifyTurnCaller({
          caller,
          lifecycle,
          sessionId,
          settled: {
            isError: true,
            output: err?.message ?? "The subagent turn failed.",
          },
        });
        return;
      }
      const structured = reply(ctx.view, event.data.turnId).find((part) => part.kind === "result");
      const output =
        structured !== undefined
          ? structured.value
          : (replyText(ctx.view, event.data.turnId) ?? "");
      await workflowCallbacks.notifyTurnCaller({
        caller,
        lifecycle,
        sessionId,
        settled: {
          output,
        },
      });
    },
  };
}

function createHostedChannelRegistry(channels: readonly ResolvedChannelDefinition[]): {
  readonly registerAdHoc: (key: string, adapter: ChannelAdapter) => void;
  readonly registry: RuntimeChannelRegistry;
} {
  const byKey = new Map<string, CompiledChannel<any, any, any>>();
  byKey.set(SUBAGENT_ADAPTER_KIND, wrapCompiledAdapter(createHostedSubagentAdapter()));
  for (const channel of channels) {
    if (channel.definition !== undefined) {
      byKey.set(channel.name, channel.definition);
    } else if (channel.adapter !== undefined) {
      byKey.set(channel.name, wrapCompiledAdapter(channel.adapter));
    }
  }
  const registerAdHoc = (key: string, adapter: ChannelAdapter) => {
    if (byKey.has(key)) return;
    byKey.set(key, wrapCompiledAdapter(adapter));
  };
  return {
    registerAdHoc,
    registry: {
      require(key, sessionId) {
        const found = byKey.get(key);
        if (found === undefined) throw new ChannelNotRegisteredError(key, sessionId);
        return found;
      },
    },
  };
}

function parseAuthorizationCallbackObject(
  value: unknown,
): AuthorizationCallbackInput["callback"] | undefined {
  if (!isObject(value) || typeof value.method !== "string" || !isObject(value.params)) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(value.params)) {
    if (typeof v === "string") params[k] = v;
  }
  return {
    ...(typeof value.body === "string" && { body: value.body }),
    method: value.method,
    params,
  };
}

export function extractAuthorizationCallbacks(
  payload: unknown,
): readonly AuthorizationCallbackInput[] {
  if (!isObject(payload)) return [];
  const rawList = Array.isArray(payload.payloads) ? payload.payloads : [payload];
  const callbacks: AuthorizationCallbackInput[] = [];
  for (const item of rawList) {
    if (!isObject(item)) continue;
    const candidate = isObject(item.authorizationCallback) ? item.authorizationCallback : item;
    const parsedCallback = parseAuthorizationCallbackObject(candidate.callback);
    if (
      typeof candidate.attemptId === "string" &&
      typeof candidate.connectionName === "string" &&
      parsedCallback !== undefined
    ) {
      callbacks.push({
        attemptId: candidate.attemptId,
        callback: parsedCallback,
        connectionName: candidate.connectionName,
      });
    }
  }
  return callbacks;
}

function toAbortableReadable<T>(
  open: (signal: AbortSignal) => AsyncIterable<T>,
  signal?: AbortSignal,
): ReadableStream<T> {
  const cancelController = new AbortController();
  const readSignal =
    signal === undefined
      ? cancelController.signal
      : AbortSignal.any([signal, cancelController.signal]);
  const iterator = open(readSignal)[Symbol.asyncIterator]();
  return new ReadableStream<T>({
    async pull(controller) {
      if (readSignal.aborted) {
        controller.close();
        return;
      }
      const next = await iterator.next();
      if (cancelController.signal.aborted) return;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      cancelController.abort();
      await iterator.return?.();
    },
  });
}

function resolveSessionRuntimeConfig(
  options: HostedWorldActorRuntimeOptions,
): SessionRuntimeConfig {
  const extra = {
    ...(options.agentSessionRuntimeOverrides !== undefined && {
      agentSessionRuntimeOverrides: options.agentSessionRuntimeOverrides,
    }),
    ...(options.dynamicSubagentAgentConfig !== undefined && {
      dynamicSubagentAgentConfig: options.dynamicSubagentAgentConfig,
    }),
  };
  if (options.agent !== undefined) {
    return { agent: options.agent, ...extra };
  }
  if (options.compiledArtifactsSource !== undefined) {
    return {
      compiledArtifactsSource: options.compiledArtifactsSource,
      ...(options.nodeId !== undefined && { nodeId: options.nodeId }),
      ...extra,
    };
  }
  if (readBundledCompiledArtifacts() !== null) {
    return {
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      ...(options.nodeId !== undefined && { nodeId: options.nodeId }),
      ...extra,
    };
  }
  throw new Error(
    "createHostedWorldActorRuntime requires either `compiledArtifactsSource`, `agent`, or bundled compiled artifacts.",
  );
}

function resolveChannelMetaForRun(
  input: RunInput,
  registerAdHocAdapter: (key: string, adapter: ChannelAdapter) => void,
): ChannelDeliveryMeta | undefined {
  if (input.adapter.kind === SUBAGENT_ADAPTER_KIND || input.callback !== undefined) {
    const mergedState: Record<string, unknown> = {};
    if (isObject(input.adapter.state)) Object.assign(mergedState, input.adapter.state);
    if (isObject(input.input.state)) Object.assign(mergedState, input.input.state);
    if (input.callback !== undefined) mergedState.__eveCallback = input.callback;
    if (input.earlierCallerProtocol !== undefined) {
      mergedState.__eveEarlierCallerProtocol = input.earlierCallerProtocol;
    }
    return {
      channelKey: SUBAGENT_ADAPTER_KIND,
      ...(input.continuationToken !== undefined && {
        continuationToken: input.continuationToken,
      }),
      ...(Object.keys(mergedState).length > 0 && { statePatch: mergedState as JsonObject }),
    };
  }
  const needsChannel =
    input.channelName !== undefined ||
    hasAdapterEventHandlers(input.adapter) ||
    input.input.state !== undefined ||
    input.adapter.state !== undefined;
  if (!needsChannel) return undefined;
  const channelKey = input.channelName ?? input.adapter.kind;
  registerAdHocAdapter(channelKey, input.adapter);
  const statePatch: Record<string, unknown> = {};
  if (isObject(input.adapter.state)) Object.assign(statePatch, input.adapter.state);
  if (isObject(input.input.state)) Object.assign(statePatch, input.input.state);
  return {
    channelKey,
    ...(input.continuationToken !== undefined && {
      continuationToken: input.continuationToken,
    }),
    ...(Object.keys(statePatch).length > 0 && { statePatch: statePatch as JsonObject }),
  };
}

function hasInitialDeliveryContent(input: RunInput): boolean {
  return (
    input.input.message !== undefined ||
    (input.input.context !== undefined && input.input.context.length > 0)
  );
}

function principalOf(auth: SessionAuthContext | null | undefined): Principal | undefined {
  if (auth === undefined || auth === null) return undefined;
  return defined({ id: auth.principalId, issuer: auth.issuer, type: auth.principalType });
}

function deliverySourceFromMeta(
  delivery: { readonly channelKind?: string; readonly channelName?: string } | undefined,
): { readonly channel: string; readonly channelName?: string } | undefined {
  if (delivery?.channelKind === undefined) return undefined;
  return {
    channel: delivery.channelKind,
    ...(delivery.channelName !== undefined && { channelName: delivery.channelName }),
  };
}

function buildInitialStepInput(input: RunInput): HarnessStepInput {
  const deliveryId = input.delivery?.deliveryId ?? input.idempotencyKey;
  const parts = input.input.message !== undefined ? userPartsOf(input.input.message) : [];
  const source = deliverySourceFromMeta(input.delivery);
  const principal = principalOf(input.auth);
  const stepInput: HarnessStepInput = {
    auth: input.auth,
    ...(input.input.context !== undefined &&
      input.input.context.length > 0 && { context: input.input.context }),
    ...(deliveryId !== undefined && {
      deliveries: [
        {
          deliveryId,
          ...(input.input.history !== undefined &&
            input.input.history.length > 0 && {
              history: toImportedHistoryMessages(input.input.history),
            }),
          parts,
          ...(principal !== undefined && { principal }),
          ...(source !== undefined && { source }),
        },
      ],
    }),
    ...(input.input.history !== undefined &&
      input.input.history.length > 0 && { history: input.input.history }),
    initiator: input.initiatorAuth ?? input.auth,
    ...(input.input.message !== undefined && { message: input.input.message }),
    ...(input.input.metadata !== undefined && { metadata: input.input.metadata }),
    ...(input.input.outputSchema !== undefined && { outputSchema: input.input.outputSchema }),
    ...(input.steeredBy !== undefined &&
      input.steeredBy.length > 0 && { steeredBy: input.steeredBy }),
  };
  return attachClientContext(
    attachInputText(stepInput, readInputText(input.input)),
    readClientContext(input.input),
  );
}

function buildSendStepInput(
  command: Extract<SessionCommand, { readonly kind: "send" }>,
  deliveryId: string,
): HarnessStepInput {
  const payload = command.payload;
  const source = deliverySourceFromMeta(command.delivery);
  const authCallbacks = extractAuthorizationCallbacks(payload);
  if (authCallbacks.length > 0 && payload.message === undefined && !payload.answers?.length) {
    return {
      authorizationCallbacks: authCallbacks,
      ...(command.auth !== undefined && { auth: command.auth }),
      deliveries: [{ deliveryId, parts: [], ...(source !== undefined && { source }) }],
    };
  }
  if (command.reply === true) {
    return {
      ...(command.auth !== undefined && { auth: command.auth }),
      deliveries: [{ deliveryId, parts: [], reply: true, ...(source !== undefined && { source }) }],
      ...(payload.message !== undefined && { message: payload.message }),
      ...(isObject(payload.metadata) && { metadata: payload.metadata as JsonObject }),
      turnPolicy: command.turnPolicy ?? "queue",
    };
  }
  const answers: SubmittedAnswer[] | undefined =
    payload.answers !== undefined && payload.answers.length > 0
      ? payload.answers.map((answer) => ({
          deliveryId,
          interactionId: answer.interactionId,
          ...(answer.optionId !== undefined && { optionId: answer.optionId }),
          responder: command.auth ?? payload.auth ?? null,
          responseId: `r_${crypto.randomUUID()}`,
          ...(answer.text !== undefined && { text: answer.text }),
        }))
      : undefined;
  const effectiveAuth = command.auth !== undefined ? command.auth : payload.auth;
  const principal = principalOf(effectiveAuth);
  const parts = payload.message !== undefined ? userPartsOf(payload.message) : [];
  const stepInput: HarnessStepInput = {
    ...(answers !== undefined && { answers }),
    ...(authCallbacks.length > 0 && { authorizationCallbacks: authCallbacks }),
    ...(effectiveAuth !== undefined && { auth: effectiveAuth }),
    ...(payload.context !== undefined &&
      payload.context.length > 0 && { context: payload.context }),
    deliveries: [
      {
        deliveryId,
        ...(payload.history !== undefined &&
          payload.history.length > 0 && { history: toImportedHistoryMessages(payload.history) }),
        parts,
        ...(principal !== undefined && { principal }),
        ...(source !== undefined && { source }),
      },
    ],
    ...(payload.history !== undefined &&
      payload.history.length > 0 && { history: payload.history }),
    ...(payload.message !== undefined && { message: payload.message }),
    ...(isObject(payload.metadata) && { metadata: payload.metadata as JsonObject }),
    ...(payload.outputSchema !== undefined && { outputSchema: payload.outputSchema }),
    ...(command.preserveAuthAttributes !== undefined && {
      preserveAuthAttributes: command.preserveAuthAttributes,
    }),
    ...(command.principalPolicy !== undefined && { principalPolicy: command.principalPolicy }),
    ...(command.steeredBy !== undefined &&
      command.steeredBy.length > 0 && { steeredBy: command.steeredBy }),
    ...(command.turnPolicy !== undefined && { turnPolicy: command.turnPolicy }),
  };
  return attachClientContext(
    attachInputText(
      stepInput,
      command.caller !== undefined ? "" : (payload.answerText ?? readInputText(payload)),
    ),
    readClientContext(payload),
  );
}

export function createLazyEventStreamHandle(input: {
  readonly claimedContinuation?: boolean;
  readonly deliveryId?: string;
  readonly open: (signal: AbortSignal) => AsyncIterable<SessionStreamEvent>;
  readonly sessionId: string;
}): RunHandle {
  let events: ReadableStream<SessionStreamEvent> | undefined;
  return {
    get events() {
      events ??= toAbortableReadable(input.open);
      return events;
    },
    sessionId: input.sessionId,
    ...(input.deliveryId !== undefined && { deliveryId: input.deliveryId }),
    ...(input.claimedContinuation !== undefined && {
      claimedContinuation: input.claimedContinuation,
    }),
  };
}

interface ChannelDeliverOutcome {
  readonly deletedUserStateKeys?: readonly string[];
  readonly dropped: boolean;
  readonly payload?: DeliverPayload | RunInput["input"];
  readonly stateChanged: boolean;
  readonly statePatch?: JsonObject;
  readonly userStatePatch?: Readonly<Record<string, unknown>>;
}

function sessionNotFoundError(sessionId: string): Error {
  return Object.assign(new Error(`Session "${sessionId}" not found.`), {
    name: "WorkflowRunNotFoundError",
  });
}

function tryRequireAdapter(
  registry: RuntimeChannelRegistry,
  channelKey: string,
  sessionId: string,
): ChannelAdapter | undefined {
  try {
    return registry.require(channelKey, sessionId).adapter;
  } catch {
    return undefined;
  }
}

function mergeDeliveredPayload<T extends DeliverPayload | RunInput["input"]>(
  base: T,
  delivered: DeliverPayload | RunInput["input"] | undefined,
): T {
  const deliveredHistory =
    delivered !== undefined && "history" in delivered && delivered.history !== undefined
      ? delivered.history
      : base.history;
  const baseAuth = "auth" in base ? base.auth : undefined;
  return attachClientContext(
    attachInputText(
      {
        ...(baseAuth !== undefined && { auth: baseAuth }),
        ...delivered,
        ...(deliveredHistory !== undefined && { history: deliveredHistory }),
      } as T,
      delivered !== undefined ? readInputText(delivered) : readInputText(base),
    ),
    (delivered !== undefined ? readClientContext(delivered) : undefined) ?? readClientContext(base),
  );
}

function diffUserStateEntries(
  beforeJson: ReadonlyMap<string, string | undefined>,
  after: Readonly<Record<string, unknown>>,
): {
  readonly deletedUserStateKeys?: readonly string[];
  readonly userStatePatch?: Readonly<Record<string, unknown>>;
} {
  const patch: Record<string, unknown> = {};
  const deleted: string[] = [];
  for (const [key, value] of Object.entries(after)) {
    if (!beforeJson.has(key) || beforeJson.get(key) !== JSON.stringify(value)) {
      patch[key] = value;
    }
  }
  for (const key of beforeJson.keys()) {
    if (!(key in after)) {
      deleted.push(key);
    }
  }
  if (deleted.length > 0) {
    patch[DELETED_USER_STATE_KEYS_STATE_KEY] = deleted;
  }
  return {
    ...(deleted.length > 0 && { deletedUserStateKeys: deleted }),
    ...(Object.keys(patch).length > 0 && { userStatePatch: patch }),
  };
}

function applyUserStatePatchToMap(
  base: Readonly<Record<string, unknown>> | undefined,
  patch: Readonly<Record<string, unknown>> | undefined,
  deletedKeys: readonly string[] | undefined,
): Record<string, unknown> | undefined {
  if (patch === undefined && (deletedKeys === undefined || deletedKeys.length === 0)) {
    return base === undefined ? undefined : { ...base };
  }
  const merged: Record<string, unknown> = { ...base };
  if (patch !== undefined) {
    for (const [key, value] of Object.entries(patch)) {
      if (key === DELETED_USER_STATE_KEYS_STATE_KEY) continue;
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
  }
  if (deletedKeys !== undefined) {
    for (const key of deletedKeys) delete merged[key];
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function runChannelDeliver(input: {
  readonly adapter: ChannelAdapter;
  readonly auth: SessionAuthContext | null | undefined;
  readonly bindingAuth?: SessionAuthContext | null;
  readonly continuationToken?: string;
  readonly initiatorAuth?: SessionAuthContext | null;
  readonly initialState?: Readonly<Record<string, unknown>>;
  readonly payload: DeliverPayload | RunInput["input"];
  readonly preserveAuthAttributes?: readonly string[];
  readonly principalPolicy?: PrincipalPolicy;
  readonly record?: WorldSessionRecord;
  readonly sessionId: string;
  readonly steeredBy?: readonly SessionAuthContext[];
}): Promise<ChannelDeliverOutcome> {
  const { adapter, sessionId } = input;
  const payload = input.payload;
  if (typeof adapter.deliver !== "function") {
    return { dropped: false, payload, stateChanged: false };
  }
  const seeded = seedChannelState(adapter.state, input.initialState);
  const beforeStateJson = JSON.stringify(seeded);
  let currentAuth: SessionAuthContext | null;
  let initiatorAuth: SessionAuthContext | null;
  let steeredBy: readonly SessionAuthContext[] | undefined;
  if (input.record === undefined) {
    currentAuth = input.auth ?? null;
    initiatorAuth = input.initiatorAuth ?? currentAuth;
    steeredBy =
      input.steeredBy !== undefined && input.steeredBy.length > 0 ? input.steeredBy : undefined;
  } else {
    const proj = storedProjection(input.record.state);
    const between = activeTurnOf(input.record.state) === undefined;
    const open = openInteractions(proj.view);
    const hasMessage =
      payload.message !== undefined ||
      (payload.context !== undefined && payload.context.length > 0);
    const pre = resolvePreDeliverPrincipal({
      deliveryAuth: input.auth,
      deliverySteeredBy: input.steeredBy,
      hasDelivery: true,
      hasMessagePayload: hasMessage,
      hasOpenApproval: !between && open.some((request) => request.request.kind === "approval"),
      preserveAuthAttributes: input.preserveAuthAttributes,
      previousAuth: input.record.auth?.current ?? input.bindingAuth ?? null,
      previousSteeredBy: input.record.auth?.steeredBy,
      principalPolicy: input.principalPolicy ?? "match",
      sessionStarted: proj.view.session.status !== "new",
      startedBetweenTurns: between,
    });
    currentAuth = pre.turnAuth ?? null;
    initiatorAuth = input.record.auth?.initiator ?? pre.setInitiator ?? currentAuth;
    steeredBy = pre.steeredBy !== undefined && pre.steeredBy.length > 0 ? pre.steeredBy : undefined;
  }
  const { container, ctx } = buildChannelAdapterCtx({
    adapter,
    auth: currentAuth,
    continuationToken: input.continuationToken,
    sessionId,
    state: seeded,
  });
  container.set(AuthKey, currentAuth);
  container.set(InitiatorAuthKey, initiatorAuth);
  if (steeredBy !== undefined) container.set(SteeredByKey, steeredBy);
  else container.delete(SteeredByKey);
  container.setVirtualContext(SessionKey, {
    ...container.require(SessionKey),
    auth: {
      current: currentAuth,
      initiator: initiatorAuth,
      ...(steeredBy !== undefined && { steeredBy }),
    },
  });
  if (input.record?.userState !== undefined) {
    await deserializeValidatedCoreEntries(structuredClone(input.record.userState), container);
  }
  const beforeUserState = splitSessionContext(serializeCoreEntries(container)).userState ?? {};
  const beforeUserStateJson = new Map<string, string | undefined>(
    Object.entries(beforeUserState).map(([k, v]) => [k, JSON.stringify(v)]),
  );
  const existingPayloadAuth = "auth" in payload ? payload.auth : undefined;
  const deliverInput: DeliverPayload =
    input.auth === undefined || existingPayloadAuth !== undefined
      ? (payload as DeliverPayload)
      : attachClientContext(
          attachInputText(
            { ...payload, auth: input.auth } as DeliverPayload,
            readInputText(payload),
          ),
          readClientContext(payload),
        );
  const deliveredPayload = await contextStorage.run(container, () =>
    adapter.deliver!(deliverInput, ctx),
  );
  const afterUserState = splitSessionContext(serializeCoreEntries(container)).userState ?? {};
  const { deletedUserStateKeys, userStatePatch } = diffUserStateEntries(
    beforeUserStateJson,
    afterUserState,
  );
  const afterStateJson = JSON.stringify(ctx.state);
  const stateChanged = afterStateJson !== beforeStateJson;
  if (deliveredPayload === undefined) {
    return {
      ...(deletedUserStateKeys !== undefined && { deletedUserStateKeys }),
      dropped: true,
      stateChanged,
      ...(stateChanged && { statePatch: JSON.parse(afterStateJson) as JsonObject }),
      ...(userStatePatch !== undefined && { userStatePatch }),
    };
  }
  return {
    ...(deletedUserStateKeys !== undefined && { deletedUserStateKeys }),
    dropped: false,
    payload: deliveredPayload,
    stateChanged,
    statePatch: JSON.parse(afterStateJson) as JsonObject,
    ...(userStatePatch !== undefined && { userStatePatch }),
  };
}

function initialContextPatchOf(
  serializedContext: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const slice = splitSessionContext(serializedContext);
  const merged = {
    ...slice.harnessState,
    ...slice.userState,
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export interface HostedWorldActorRuntimeInternal {
  readonly resolveRawContinuationAlias: (token: string) => Promise<string | undefined>;
  readonly runtime: HostedWorldActorRuntime;
}

export function createHostedWorldActorRuntime(
  options: HostedWorldActorRuntimeOptions = {},
): HostedWorldActorRuntime {
  return createHostedWorldActorRuntimeInternal(options).runtime;
}

export function createHostedWorldActorRuntimeInternal(
  options: HostedWorldActorRuntimeOptions = {},
  internalOptions: {
    readonly createExternalHookDecoder?: (world: WorldPort) => ExternalHookPayloadDecoder;
    readonly dispatchRootSession?: <TCommand extends SessionCommand>(
      input: DispatchSessionInput<TCommand>,
    ) => Promise<SessionCommandResult<TCommand>>;
    readonly registerHostRoute?: boolean;
    readonly resolveAliasSessionId?: (sessionId: string) => Promise<string | undefined>;
  } = {},
): HostedWorldActorRuntimeInternal {
  const now = options.now ?? Date.now;
  const servedAgent = options.compiledArtifactsSource?.agentId;
  const codeRevision = options.codeRevision ?? resolveProcessCodeRevision();
  const externalWaitUntil = options.waitUntil;
  const inflight = createInflightTracker((promise) => {
    (externalWaitUntil ?? readVercelRequestWaitUntil())?.(promise);
  });
  const ownNodeId =
    options.nodeId !== undefined && options.nodeId !== ROOT_RUNTIME_AGENT_NODE_ID
      ? options.nodeId
      : undefined;
  const ownSubagentTarget: PersistedSubagentRuntimeTarget | undefined =
    ownNodeId !== undefined ||
    options.dynamicSubagentAgentConfig !== undefined ||
    options.agentSessionRuntimeOverrides !== undefined
      ? {
          ...(options.agentSessionRuntimeOverrides !== undefined && {
            agentSessionRuntimeOverrides: options.agentSessionRuntimeOverrides,
          }),
          ...(options.dynamicSubagentAgentConfig !== undefined && {
            dynamicSubagentAgentConfig: options.dynamicSubagentAgentConfig,
          }),
          ...(ownNodeId !== undefined && { nodeId: ownNodeId }),
        }
      : undefined;
  const isRootCompiledRuntime = options.agent === undefined && ownSubagentTarget === undefined;
  const inFlightIdempotencyKeys = new Map<string, Promise<boolean>>();
  const childRuntimes = new Map<string, HostedWorldActorRuntime>();
  const retiringChildRuntimes = new Set<HostedWorldActorRuntime>();
  const activeQueueCalls = new Set<Promise<unknown>>();
  const sessionSubagentTargets = new Map<string, string | null>();

  const getOrCreateChildRuntime = (
    target: PersistedSubagentRuntimeTarget,
    targetKey: string,
    queueNamespace: string,
    world: WorldPort,
  ): HostedWorldActorRuntime => {
    const existing = childRuntimes.get(targetKey);
    if (existing !== undefined) {
      childRuntimes.delete(targetKey);
      childRuntimes.set(targetKey, existing);
      return existing;
    }
    const childRunInRequest =
      options.runInRequest !== undefined
        ? options.runInRequest
        : process.env.VERCEL === "1"
          ? false
          : undefined;
    const created = createHostedWorldActorRuntimeInternal(
      {
        ...options,
        ...(target.agentSessionRuntimeOverrides !== undefined && {
          agentSessionRuntimeOverrides: target.agentSessionRuntimeOverrides,
        }),
        autoRegisterQueueHandler: false,
        ...(target.dynamicSubagentAgentConfig !== undefined && {
          dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
        }),
        ...(target.nodeId !== undefined && { nodeId: target.nodeId }),
        queueNamespace,
        ...(childRunInRequest !== undefined && { runInRequest: childRunInRequest }),
        world,
      },
      {
        ...(internalOptions.createExternalHookDecoder !== undefined && {
          createExternalHookDecoder: internalOptions.createExternalHookDecoder,
        }),
        dispatchRootSession: (input) => dispatchSessionImpl(input),
        registerHostRoute: false,
      },
    ).runtime;
    childRuntimes.set(targetKey, created);
    if (childRuntimes.size > MAX_CHILD_RUNTIMES) {
      const oldest = childRuntimes.keys().next().value;
      if (oldest !== undefined) {
        const evicted = childRuntimes.get(oldest);
        childRuntimes.delete(oldest);
        if (evicted !== undefined) {
          retiringChildRuntimes.add(evicted);
          void evicted
            .idle()
            .catch(() => undefined)
            .then(() => evicted.close().catch(() => undefined))
            .finally(() => {
              retiringChildRuntimes.delete(evicted);
            });
        }
      }
    }
    return created;
  };

  const resolveChildRuntimeForSession = async (
    context: {
      readonly actor: WorldAgentRuntime;
      readonly queueNamespace: string;
      readonly world: WorldPort;
    },
    sessionId: string,
  ): Promise<HostedWorldActorRuntime | undefined> => {
    if (!isRootCompiledRuntime) return undefined;
    const cachedKey = sessionSubagentTargets.get(sessionId);
    if (cachedKey === null) {
      rememberLru(sessionSubagentTargets, sessionId, null, MAX_SESSION_OWNER_CACHE);
      return undefined;
    }
    if (cachedKey !== undefined) {
      const cachedRuntime = childRuntimes.get(cachedKey);
      if (cachedRuntime !== undefined) {
        rememberLru(sessionSubagentTargets, sessionId, cachedKey, MAX_SESSION_OWNER_CACHE);
        childRuntimes.delete(cachedKey);
        childRuntimes.set(cachedKey, cachedRuntime);
        return cachedRuntime;
      }
    }
    const record = await context.actor.getRecord(sessionId).catch(() => undefined);
    let target = readPersistedSubagentTarget(
      record?.harnessState?.[SUBAGENT_RUNTIME_TARGET_STATE_KEY],
    );
    let runFound = false;
    if (target === undefined) {
      const run = await context.world.runs
        .get(sessionId, { resolveData: "none" })
        .catch(() => undefined);
      if (run !== undefined) {
        runFound = true;
        const attrs = (
          run as { readonly attributes?: Readonly<Record<string, string | undefined>> }
        ).attributes;
        const rawNodeId = attrs?.[SUBAGENT_ATTRIBUTE];
        if (
          typeof rawNodeId === "string" &&
          rawNodeId.length > 0 &&
          rawNodeId !== ROOT_RUNTIME_AGENT_NODE_ID
        ) {
          target = { nodeId: rawNodeId };
        }
      }
    }
    if (target === undefined) {
      if (record !== undefined || runFound) {
        rememberLru(sessionSubagentTargets, sessionId, null, MAX_SESSION_OWNER_CACHE);
      }
      return undefined;
    }
    const targetKey = JSON.stringify(target);
    const child = getOrCreateChildRuntime(target, targetKey, context.queueNamespace, context.world);
    rememberLru(sessionSubagentTargets, sessionId, targetKey, MAX_SESSION_OWNER_CACHE);
    return child;
  };

  let readyPromise: Promise<InitializedHostedActor> | undefined;
  let initializedActor: WorldAgentRuntime | undefined;
  let closed = false;

  const ensureReady = (): Promise<InitializedHostedActor> => {
    if (closed) {
      return Promise.reject(new Error("Hosted WorldActor runtime has been closed."));
    }
    readyPromise ??= (async () => {
      const runtimeConfig = resolveSessionRuntimeConfig(options);
      const agent =
        runtimeConfig.agent ??
        (await resolveSessionAgentFromSource({
          compiledArtifactsSource: runtimeConfig.compiledArtifactsSource,
          ...(runtimeConfig.dynamicSubagentAgentConfig !== undefined && {
            dynamicSubagentAgentConfig: runtimeConfig.dynamicSubagentAgentConfig,
          }),
          nodeId: runtimeConfig.nodeId,
        }));
      const agentConfig = agent.config;
      if (agentConfig === undefined) {
        throw new Error(
          `Agent "${agent.name ?? agent.id}" has no RuntimeAgentDefinition config for WorldActor execution.`,
        );
      }
      const agentName = agent.name ?? agent.id;
      const worldAgentKey = agent.hostMetadata?.agentName ?? agentName;
      await workflowRuns.installWorkflowVm(agent.settings.workflowVm);
      const { release: releaseWorld, world } = await resolveInstalledOrDefaultWorld(options.world);
      try {
        const specVersion = requireFencedWorld(world);
        const queueNamespace =
          options.queueNamespace ?? deriveEveWorldActorQueueNamespace(worldAgentKey);
        const openEventsChannel = await resolveOpenEventsChannel(world, options.openEventsChannel);
        const decodeExternalHookPayload = internalOptions.createExternalHookDecoder?.(world);
        const io = createRunIo(
          {
            ...(decodeExternalHookPayload !== undefined && { decodeExternalHookPayload }),
            queueNamespace,
            world,
          },
          specVersion,
        );
        const prefix = queuePrefixOf(io.topic);

        let actor!: WorldAgentRuntime;
        const deliverAuthCallback = async (
          sessionId: string,
          callback: AuthorizationCallbackInput,
        ): Promise<boolean> => {
          const child = await resolveChildRuntimeForSession(
            { actor, queueNamespace, world },
            sessionId,
          );
          if (child !== undefined) {
            return await child.deliverAuthorizationCallback(sessionId, callback);
          }
          if (!(await readLiveSession(actor, world, sessionId, now)).live) return false;
          await actor.deliver(
            sessionId,
            { authorizationCallbacks: [callback] },
            { detached: true },
          );
          return true;
        };

        const channels = agent.channels?.() ?? [];
        const { registerAdHoc, registry } = createHostedChannelRegistry(channels);
        const channelHost = createActorChannelHost(registry, {
          bindContinuationAlias: async (sessionId, token) => {
            await actor.bindContinuationAlias(sessionId, token);
          },
        });

        const lifecycle = createRuntimeStepLifecycle({
          ...(options.callbackBaseUrl !== undefined && {
            callbackBaseUrl: options.callbackBaseUrl,
          }),
          deliverAuthorizationCallback: async (sessionId, callback) => {
            await deliverAuthCallback(sessionId, callback);
          },
          persistChannelState: (sessionId, state) => {
            channelHost.stageLiveState(sessionId, JSON.parse(JSON.stringify(state)) as JsonObject);
          },
          resolveChannelAdapter: async (sessionId, resolveOptions) => {
            const record = await actor.getRecord(sessionId).catch(() => undefined);
            const binding = record?.channel;
            if (binding?.retired === true) return undefined;
            const pendingMeta = record?.pendingInputs.find(
              (entry) => entry.channelMeta !== undefined,
            )?.channelMeta;
            const channelKey = binding?.channelKey ?? pendingMeta?.channelKey;
            if (channelKey === undefined) return undefined;
            const adapter = tryRequireAdapter(registry, channelKey, sessionId);
            if (adapter === undefined) return undefined;
            const includePending =
              resolveOptions?.startingNewTurn === true || binding === undefined;
            const staged = channelHost.readStagedLiveState(sessionId);
            return {
              ...adapter,
              state: seedChannelState(adapter.state, {
                ...binding?.state,
                ...(includePending ? pendingMeta?.statePatch : undefined),
                ...staged,
              }),
            };
          },
          resolveChannelRuntime: () => exposedRuntime,
          sandbox: {
            nodeId: runtimeNodeId(agent),
            resolve: () => agent.sandbox(),
          },
          ...(options.toolStubHost !== undefined && { toolStubHost: options.toolStubHost }),
        });
        const sandboxAppRoot = agent.appRoot ?? agent.hostMetadata?.appRoot;
        const coreInput = toServerCoreAgentInput(
          agentConfig,
          agentName,
          lifecycle,
          options.nodeId ?? agent.nodeId,
          {
            appRoot: sandboxAppRoot,
            ...(agent.modelMetadata !== undefined && { modelMetadata: agent.modelMetadata }),
            resolveModel: agent.resolveModel,
            ...(sandboxAppRoot !== undefined && { sandboxAppRoot }),
            workflowRuns: true,
          },
        );
        const retention = agent.settings.retention;
        const workflowToolDriver = createWorldWorkflowToolContinuationDriver({
          onRunActivity: (sessionId) => {
            if (sessionId !== undefined) lifecycle.markWorkflowRunActivity(sessionId);
          },
          ownerAgent: agent,
          queueNamespace,
          recordRemoteBinding:
            options.recordRemoteBinding ??
            ((parentSessionId, binding) => {
              const raw: object = binding;
              return recordRemoteChildBinding(parentSessionId, raw as RemoteChildBinding);
            }),
          startRun:
            options.startWorkflowToolRun ??
            (retention === undefined
              ? defaultStartWorkflowToolRun
              : (runInput) => workflowRuns.startWorkflowToolRun(runInput, { retention })),
        });
        const rawTimeout =
          agentConfig.limits?.sessionTimeoutMs ?? agent.settings.limits?.sessionTimeoutMs;
        const sessionTimeoutMs =
          rawTimeout === false
            ? undefined
            : typeof rawTimeout === "number"
              ? Number.isFinite(rawTimeout) && rawTimeout > 0
                ? rawTimeout
                : undefined
              : DEFAULT_SESSION_TIMEOUT_MS;

        const baseCoreHost = createEveCoreHost();
        const installedEveVersion = resolveInstalledEveVersion() ?? "0.0.0";
        const baseGateway = baseCoreHost.provider?.gateway;
        const runtimeAgentIdentity = {
          agentId: agent.id,
          ...(agent.name !== undefined && { agentName: agent.name }),
          eveVersion: installedEveVersion,
        };
        const gatewayPort =
          baseGateway === undefined
            ? undefined
            : {
                ...baseGateway,
                attributionHeaders: (
                  profile: Parameters<NonNullable<typeof baseGateway.attributionHeaders>>[0],
                  runtimeIdentity: Parameters<
                    NonNullable<typeof baseGateway.attributionHeaders>
                  >[1],
                ) =>
                  baseGateway.attributionHeaders?.(
                    profile,
                    runtimeIdentity ?? runtimeAgentIdentity,
                  ),
              };

        actor = createWorldAgentRuntime(coreInput, {
          agentKey: worldAgentKey,
          channelHost,
          ...(codeRevision !== undefined && { codeRevision }),
          ...(decodeExternalHookPayload !== undefined && { decodeExternalHookPayload }),
          extraContinuationDrivers: [workflowToolDriver],
          hostPorts: mergeCoreHost(baseCoreHost, {
            host: { stepLifecycle: lifecycle.port },
            ...(gatewayPort !== undefined && { provider: { gateway: gatewayPort } }),
          }),
          now,
          ...(options.maxStepsPerSlice !== undefined && {
            maxStepsPerSlice: options.maxStepsPerSlice,
          }),
          ...(options.observedRevision !== undefined && {
            observedRevision: options.observedRevision,
          }),
          ...(options.onCodeUpgraded !== undefined && {
            onCodeUpgraded: options.onCodeUpgraded,
          }),
          ...(openEventsChannel !== undefined && { openEventsChannel }),
          queueConsumerGroup: options.queueConsumerGroup ?? "default",
          queueNamespace,
          ...(options.runInRequest !== undefined && { runInRequest: options.runInRequest }),
          ...(sessionTimeoutMs !== undefined && { sessionTimeoutMs }),
          waitUntil: (promise) => {
            inflight.track(promise);
          },
          world,
        });
        initializedActor = actor;

        const handleHostedQueueMessage = async (
          message: unknown,
          meta?: WorldQueueMeta,
        ): Promise<unknown> => {
          const queueInput = (message as { readonly input?: unknown } | null)?.input;
          if (isWakeInput(queueInput)) {
            const child = await resolveChildRuntimeForSession(
              { actor, queueNamespace, world },
              queueInput.sessionId,
            );
            if (child !== undefined) {
              return await child.handleQueueMessage(message, meta);
            }
          }
          if (
            isWakeInput(queueInput) &&
            queueInput.reason === "alarm" &&
            queueInput.agentKey === worldAgentKey
          ) {
            const record = await actor.getRecord(queueInput.sessionId).catch(() => undefined);
            if (
              record !== undefined &&
              !isSessionEnded(record) &&
              storedProjection(record.state).view.session.status === "new" &&
              record.idleTimeoutAt !== undefined &&
              record.pendingInputs.length === 0 &&
              (record.pendingControls?.length ?? 0) === 0
            ) {
              const currentNow = now();
              if (currentNow >= record.idleTimeoutAt) {
                await actor.end(queueInput.sessionId, "session_timeout");
                return undefined;
              }
              return {
                timeoutSeconds: Math.min(
                  3600,
                  Math.max(1, Math.ceil((record.idleTimeoutAt - currentNow) / 1000)),
                ),
              };
            }
          }
          return await actor.handleQueueMessage(message, meta);
        };

        const queueHandler = httpQueueHandler(world, prefix, handleHostedQueueMessage);
        const shouldAutoRegisterQueue =
          options.runInRequest !== false &&
          (ownSubagentTarget === undefined
            ? options.autoRegisterQueueHandler !== false
            : options.autoRegisterQueueHandler === true);
        if (shouldAutoRegisterQueue) {
          registerWorldQueueHandler(world, prefix, handleHostedQueueMessage);
        }
        const inboxRoute = createWorldActorInboxRoute({
          agentKey: worldAgentKey,
          io,
          queueNamespace,
        });

        return {
          actor,
          agent,
          deliverAuthCallback,
          handleQueueMessage: handleHostedQueueMessage,
          inboxRoute,
          io,
          lifecycle,
          prefix,
          queueHandler,
          queueNamespace,
          registerAdHocAdapter: registerAdHoc,
          registry,
          releaseWorld,
          ...(sessionTimeoutMs !== undefined && { sessionTimeoutMs }),
          world,
          worldAgentKey,
        };
      } catch (error) {
        await releaseWorld?.().catch(() => undefined);
        throw error;
      }
    })();
    readyPromise.catch(() => {
      readyPromise = undefined;
    });
    return readyPromise;
  };

  const hostedRoute: HostedRoute = {
    cancelRun: () => undefined,
    async deliver(token, payload) {
      if (closed) return undefined;
      const inboxAddress = parseWorldActorInboxAddress(token);
      if (inboxAddress !== undefined) {
        if (
          options.queueNamespace !== undefined &&
          inboxAddress.queueNamespace !== undefined &&
          inboxAddress.queueNamespace !== options.queueNamespace
        ) {
          return undefined;
        }
        const { inboxRoute } = await ensureReady();
        return await inboxRoute.deliver(token, payload);
      }
      if (!isSignInCallbackToken(token)) return undefined;
      const rawSessionId = extractSessionIdFromAuthHookToken(token);
      if (rawSessionId === undefined) return undefined;
      const { deliverAuthCallback, io } = await ensureReady();
      let sessionId = rawSessionId;
      let handle = await io.open(sessionId, false);
      if (handle === undefined && internalOptions.resolveAliasSessionId !== undefined) {
        const adoptedId = await internalOptions.resolveAliasSessionId(rawSessionId);
        if (adoptedId !== undefined) {
          sessionId = adoptedId;
          handle = await io.open(sessionId, false);
        }
      }
      if (handle === undefined) return undefined;
      const callbacks = extractAuthorizationCallbacks(payload);
      if (callbacks.length === 0) return "delivered";
      for (const callback of callbacks) {
        if (!(await deliverAuthCallback(sessionId, callback))) return "gone";
      }
      return "delivered";
    },
    runEnded: () => undefined,
  };
  const unregisterHostRoute =
    internalOptions.registerHostRoute === false ? () => undefined : registerHost(hostedRoute);

  const resolveRawContinuationAlias = async (token: string): Promise<string | undefined> => {
    const { actor } = await ensureReady();
    return await actor.resolveContinuationAlias(token);
  };

  const sessionHandle = (
    sessionId: string,
    deliveryId: string | undefined,
    claimedContinuation?: boolean,
  ): RunHandle =>
    createLazyEventStreamHandle({
      ...(claimedContinuation !== undefined && { claimedContinuation }),
      ...(deliveryId !== undefined && { deliveryId }),
      open: (signal) => ({
        async *[Symbol.asyncIterator]() {
          const { actor } = await ensureReady();
          yield* actor.stream(sessionId, { follow: true, signal });
        },
      }),
      sessionId,
    });

  const resolveActiveSessionId = async (token: string): Promise<string | undefined> => {
    assertAllowedContinuationToken(token);
    const { actor, world } = await ensureReady();
    const sessionId = await actor.resolveContinuationAlias(token);
    if (sessionId === undefined) return undefined;
    return (await readLiveSession(actor, world, sessionId, now)).live ? sessionId : undefined;
  };

  const settleDuplicateSend = <TCommand extends SessionCommand>(
    actor: WorldAgentRuntime,
    sessionId: string,
    deliveryId: string,
    source: string,
  ): SessionCommandResult<TCommand> => {
    if (actor.settleControl !== undefined) {
      inflight.track(
        actor.settleControl(sessionId, {
          deliveryId,
          outcome: "ignored",
          reason: "duplicate idempotency key",
          source,
        }),
      );
    }
    return {
      deliveryId,
      sessionId,
      status: "accepted",
    } as SessionCommandResult<TCommand>;
  };

  const withInflightIdempotencyKey = async <T>(
    sessionId: string,
    idempotencyKey: string | undefined,
    fn: (claimDeferred?: PromiseWithResolvers<boolean>) => Promise<T>,
    onDuplicate?: () => Promise<T>,
  ): Promise<T> => {
    if (idempotencyKey === undefined) return await fn(undefined);
    const inflightKey = `${sessionId}\0${idempotencyKey}`;
    if (onDuplicate !== undefined) {
      while (inFlightIdempotencyKeys.has(inflightKey)) {
        if ((await inFlightIdempotencyKeys.get(inflightKey)) === true) {
          return await onDuplicate();
        }
      }
    }
    const claimDeferred = Promise.withResolvers<boolean>();
    inFlightIdempotencyKeys.set(inflightKey, claimDeferred.promise);
    try {
      return await fn(claimDeferred);
    } finally {
      if (inFlightIdempotencyKeys.get(inflightKey) === claimDeferred.promise) {
        inFlightIdempotencyKeys.delete(inflightKey);
      }
      claimDeferred.resolve(false);
    }
  };

  const dispatchSessionImpl = async <TCommand extends SessionCommand>(
    input: DispatchSessionInput<TCommand>,
  ): Promise<SessionCommandResult<TCommand>> => {
    const sessionId = input.sessionId;
    const siblingBatch = siblingDeliveriesByCommand.get(input.command);
    const command = identifyCommand(input.command);
    const ready = await ensureReady();
    const child = await resolveChildRuntimeForSession(ready, sessionId);
    if (child !== undefined) {
      return await child.dispatchSession(input);
    }
    const { actor, agent, io, lifecycle, registry, world } = ready;
    const sendCommand =
      command.kind === "send"
        ? (command as Extract<SessionCommand, { readonly kind: "send" }>)
        : undefined;
    return await withInflightIdempotencyKey(
      sessionId,
      sendCommand?.idempotencyKey,
      (claimDeferred) =>
        dispatchSessionOwnedImpl({
          actor,
          agent,
          claimDeferred,
          command,
          io,
          lifecycle,
          registry,
          sessionId,
          siblingBatch,
          world,
        }),
      sendCommand === undefined
        ? undefined
        : async () => {
            const liveCheck = await readLiveSession(actor, world, sessionId, now);
            if (!liveCheck.live) return inactiveCommandResult(command);
            const dupDeliveryId =
              sendCommand.delivery?.deliveryId ??
              sendCommand.idempotencyKey ??
              `d_${crypto.randomUUID()}`;
            return settleDuplicateSend<TCommand>(
              actor,
              sessionId,
              dupDeliveryId,
              sendCommand.delivery?.channelKind ?? "channel",
            );
          },
    );
  };

  const dispatchSessionOwnedImpl = async <TCommand extends SessionCommand>(input: {
    readonly actor: WorldAgentRuntime;
    readonly agent: SessionAgent;
    readonly claimDeferred?: PromiseWithResolvers<boolean>;
    readonly command: TCommand;
    readonly io: RunIo;
    readonly lifecycle: RuntimeStepLifecycle;
    readonly registry: RuntimeChannelRegistry;
    readonly sessionId: string;
    readonly siblingBatch?: TrackedSiblingBatch;
    readonly world: WorldPort;
  }): Promise<SessionCommandResult<TCommand>> => {
    const {
      actor,
      agent,
      claimDeferred,
      command,
      io,
      lifecycle,
      registry,
      sessionId,
      siblingBatch,
      world,
    } = input;
    const live = await readLiveSession(actor, world, sessionId, now);
    if (command.kind !== "send" && !live.live) {
      return inactiveCommandResult(command);
    }

    if (command.kind === "emit-data") {
      const validated = validateCustomDataPayload(
        command.data.kind,
        command.data.value,
        command.data.id === undefined ? undefined : { id: command.data.id },
      );
      const record = live.live ? live.record : undefined;
      const notYetStarted =
        record === undefined || storedProjection(record.state).view.session.status === "new";
      if (notYetStarted) {
        if (lifecycle.enqueueActiveStepData(sessionId, validated)) {
          return activeCommandResult(command, sessionId);
        }
        const handle = await io.open(sessionId, false);
        if (handle === undefined) return inactiveCommandResult(command);
        const outcome = await io.cas<"deferred" | "ended" | "started">(handle, (existing) => {
          if (existing === undefined || isSessionEnded(existing)) {
            return { kind: "done", result: "ended" };
          }
          if (
            isSessionLeaseActive(existing, now()) ||
            storedProjection(existing.state).view.session.status !== "new"
          ) {
            return { kind: "done", result: "started" };
          }
          const prev = existing.harnessState?.[DEFERRED_PREWARM_DATA_KEY];
          const existingList = Array.isArray(prev)
            ? (prev as readonly DeferredCustomDataPayload[])
            : [];
          return {
            kind: "write",
            record: {
              ...existing,
              harnessState: {
                ...existing.harnessState,
                [DEFERRED_PREWARM_DATA_KEY]: [...existingList, validated],
              },
              updatedAt: now(),
            },
            result: "deferred",
          };
        });
        if (outcome.result === "ended") return inactiveCommandResult(command);
        if (outcome.result === "deferred") return activeCommandResult(command, sessionId);
      }
      const publication = commitDataFact(validated);
      const dataFact = (Array.isArray(publication) ? publication[0] : undefined) as
        | SessionEvent
        | undefined;
      if (dataFact !== undefined) {
        await actor.emitData(sessionId, {
          ...dataFact,
          meta: {
            at: new Date(now()).toISOString(),
            endOfLine: true,
            position: { index: 0, line: 0 },
          },
        });
      }
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "reset") {
      await endSessionAndWait(actor, sessionId, command.reason, command.deliveryId);
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "cancel") {
      const beforeRecord = live.live ? live.record : undefined;
      const hasActiveTurn =
        activeTurnOf(beforeRecord?.state) !== undefined ||
        (beforeRecord?.pendingInputs.length ?? 0) > 0;
      let matched = false;
      if (hasActiveTurn) {
        const result = await actor.cancel(sessionId, {
          ...(command.turnId !== undefined && { turnId: command.turnId }),
          onMatch: () => {
            matched = true;
          },
        });
        if (result !== undefined && result.cancelled !== true) matched = false;
      }
      if (command.deliveryId !== undefined && actor.settleControl !== undefined) {
        inflight.track(
          actor.settleControl(sessionId, {
            deliveryId: command.deliveryId,
            outcome: matched ? "applied" : "ignored",
            source: "cancel",
          }),
        );
      }
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "clear") {
      await actor.clear(sessionId, {
        ...(command.deliveryId !== undefined && { deliveryId: command.deliveryId }),
      });
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "compact") {
      inflight.track(
        actor.compact(sessionId, {
          ...(command.deliveryId !== undefined && { deliveryId: command.deliveryId }),
        }),
      );
      return activeCommandResult(command, sessionId);
    }

    if (command.kind !== "send") {
      const unknownKind = String((command as { readonly kind?: unknown }).kind ?? "unknown");
      const unknownDeliveryId = (command as { readonly deliveryId?: unknown }).deliveryId;
      if (typeof unknownDeliveryId === "string" && actor.settleControl !== undefined) {
        inflight.track(
          actor.settleControl(sessionId, {
            deliveryId: unknownDeliveryId,
            outcome: "failed",
            reason: `This session does not support the "${unknownKind}" command.`,
            source: unknownKind,
          }),
        );
      }
      return activeCommandResult(command, sessionId);
    }

    if (!live.live) {
      return inactiveCommandResult(command);
    }

    if (command.schedule !== undefined) {
      lifecycle.setScheduleContext(command.schedule, sessionId);
    }
    const sendCommand = command as Extract<SessionCommand, { readonly kind: "send" }>;
    const deliveryId =
      sendCommand.delivery?.deliveryId ?? sendCommand.idempotencyKey ?? `d_${crypto.randomUUID()}`;
    const currentRecord = live.record;
    if (
      sendCommand.idempotencyKey !== undefined &&
      isKnownIdempotencyKey(currentRecord, sendCommand.idempotencyKey)
    ) {
      claimDeferred?.resolve(true);
      return settleDuplicateSend<TCommand>(
        actor,
        sessionId,
        deliveryId,
        sendCommand.delivery?.channelKind ?? "channel",
      );
    }
    let effectiveCommand: Extract<SessionCommand, { readonly kind: "send" }> = sendCommand;
    let channelMeta: ChannelDeliveryMeta | undefined =
      sendCommand.caller === undefined
        ? undefined
        : {
            channelKey: SUBAGENT_ADAPTER_KIND,
            statePatch: (sendCommand.caller.replyTo.kind === "callback"
              ? {
                  __eveCallback: {
                    callId: sendCommand.caller.callId,
                    subagentName: sendCommand.caller.subagentName,
                    token: sendCommand.caller.replyTo.token,
                    url: sendCommand.caller.replyTo.url,
                  },
                  callId: null,
                  parentContinuationToken: null,
                  replyId: null,
                  subagentName: null,
                }
              : {
                  __eveCallback: null,
                  callId: sendCommand.caller.callId,
                  parentContinuationToken: sendCommand.caller.replyTo.token,
                  replyId: sendCommand.caller.replyId ?? null,
                  subagentName: sendCommand.caller.subagentName,
                }) as JsonObject,
          };
    let deliverUserStatePatch: Record<string, unknown> | undefined;
    if (channelMeta === undefined) {
      const binding = currentRecord?.channel;
      const activeChannelKey = binding?.retired === true ? undefined : binding?.channelKey;
      if (activeChannelKey !== undefined) {
        const adapter = tryRequireAdapter(registry, activeChannelKey, sessionId);
        if (adapter !== undefined && typeof adapter.deliver === "function") {
          const outcome = await runChannelDeliver({
            adapter,
            auth: sendCommand.auth !== undefined ? sendCommand.auth : sendCommand.payload.auth,
            bindingAuth: binding?.auth,
            continuationToken: binding?.continuationToken,
            initialState: binding?.state,
            payload: sendCommand.payload,
            preserveAuthAttributes: sendCommand.preserveAuthAttributes,
            principalPolicy: sendCommand.principalPolicy,
            record: currentRecord,
            sessionId,
            steeredBy: sendCommand.steeredBy,
          });
          if (outcome.userStatePatch !== undefined) {
            deliverUserStatePatch = { ...outcome.userStatePatch };
          }
          if (outcome.dropped) {
            if (
              outcome.userStatePatch !== undefined ||
              outcome.deletedUserStateKeys !== undefined ||
              (outcome.stateChanged && outcome.statePatch !== undefined)
            ) {
              const handle = await io.open(sessionId, false);
              if (handle !== undefined) {
                await io.cas(handle, (existing) => {
                  if (existing === undefined || isSessionEnded(existing)) {
                    return { kind: "done", result: undefined };
                  }
                  const nextUserState = applyUserStatePatchToMap(
                    existing.userState,
                    outcome.userStatePatch,
                    outcome.deletedUserStateKeys,
                  );
                  const nextChannel =
                    outcome.stateChanged &&
                    outcome.statePatch !== undefined &&
                    existing.channel !== undefined
                      ? { ...existing.channel, state: outcome.statePatch }
                      : existing.channel;
                  const { userState: _prevUserState, ...withoutUserState } = existing;
                  return {
                    kind: "write",
                    record: {
                      ...withoutUserState,
                      ...(nextChannel !== undefined && { channel: nextChannel }),
                      ...(nextUserState !== undefined && { userState: nextUserState }),
                      updatedAt: now(),
                    },
                    result: undefined,
                  };
                });
              }
            }
            if (actor.settleControl !== undefined) {
              inflight.track(
                actor.settleControl(sessionId, {
                  deliveryId,
                  outcome: "ignored",
                  source: sendCommand.delivery?.channelKind ?? "channel",
                }),
              );
            }
            claimDeferred?.resolve(true);
            return {
              deliveryId,
              sessionId,
              status: "accepted",
            } as SessionCommandResult<TCommand>;
          }
          effectiveCommand = {
            ...sendCommand,
            payload: mergeDeliveredPayload(sendCommand.payload, outcome.payload),
          };
          if (outcome.stateChanged && outcome.statePatch !== undefined) {
            channelMeta = {
              channelKey: activeChannelKey,
              statePatch: outcome.statePatch,
            };
          }
        } else if (isObject(sendCommand.payload.state)) {
          channelMeta = {
            channelKey: activeChannelKey,
            statePatch: sendCommand.payload.state as JsonObject,
          };
        }
      }
    }
    const persistedHistory = currentRecord?.harnessState?.[INITIAL_HISTORY_STATE_KEY];
    if (Array.isArray(persistedHistory) && persistedHistory.length > 0) {
      const initialHistory = persistedHistory as NonNullable<RunInput["input"]["history"]>;
      effectiveCommand = {
        ...effectiveCommand,
        payload: {
          ...effectiveCommand.payload,
          history:
            effectiveCommand.payload.history !== undefined
              ? [...initialHistory, ...effectiveCommand.payload.history]
              : initialHistory,
        },
      };
      deliverUserStatePatch = {
        ...deliverUserStatePatch,
        [INITIAL_HISTORY_STATE_KEY]: null,
      };
    }
    const relays = readHitlState(currentRecord?.state).relays;
    if (relays.size > 0 && currentRecord?.state !== undefined) {
      const effectiveAuth =
        effectiveCommand.auth !== undefined ? effectiveCommand.auth : effectiveCommand.payload.auth;
      const responderPrincipal = principalOf(effectiveAuth);
      const activePrincipal = principalOf(currentRecord.auth?.current);
      const allowTypedAnswer =
        effectiveAuth === undefined ||
        activePrincipal === undefined ||
        samePrincipal(responderPrincipal, activePrincipal);
      const tables = storedProjection(currentRecord.state).view;
      const routed = routeDeliverPayload({
        payload: effectiveCommand.payload,
        resolveMessage: allowTypedAnswer,
        state: currentRecord.state,
      });
      const hasSelfContent = hasDeliverableParentContent(routed.forSelf);
      const answeredWorkflowAsks: { readonly interactionId: string }[] = [];
      const workflowAskForwards: {
        readonly control: string;
        readonly message: WorkflowToolRunControlMessage;
      }[] = [];
      const withdrawnWorkflowAsks: string[] = [];
      const withdrawnWorkflowForwards: {
        readonly control: string;
        readonly message: WorkflowToolRunControlMessage;
      }[] = [];
      const answeredIds = new Set<string>();
      for (const child of routed.forChildren) {
        if (child.workflowAsk !== undefined) {
          for (const response of child.payload.answers) {
            workflowAskForwards.push({
              control: child.workflowAsk.control,
              message: {
                kind: "answer",
                requestId: response.interactionId,
                ...(effectiveAuth != null && { responderAuth: effectiveAuth }),
                response: {
                  optionId: response.optionId,
                  ...(responderPrincipal !== undefined && { responder: responderPrincipal }),
                  status: "answered",
                  text: response.text,
                },
              },
            });
            answeredWorkflowAsks.push({ interactionId: response.interactionId });
            answeredIds.add(response.interactionId);
          }
        } else {
          for (const answer of child.payload.answers) answeredIds.add(answer.interactionId);
        }
      }
      if (allowTypedAnswer && routed.forSelf?.message !== undefined) {
        for (const [interactionId, route] of relays) {
          if (
            route.workflowAsk !== undefined &&
            !answeredIds.has(interactionId) &&
            tables.interactions[interactionId]?.status === "open"
          ) {
            withdrawnWorkflowForwards.push({
              control: route.workflowAsk.control,
              message: {
                kind: "withdrawn",
                requestId: interactionId,
              },
            });
            withdrawnWorkflowAsks.push(interactionId);
          }
        }
      }
      let supersededWaiting: readonly import("#execution/tools/workflow/continuation-state.js").WorkflowToolTaskSummary[] =
        [];
      if (
        allowTypedAnswer &&
        routed.forSelf?.message !== undefined &&
        (routed.forSelf.answers === undefined || routed.forSelf.answers.length === 0) &&
        answeredIds.size === 0 &&
        activeTurnOf(currentRecord.state) !== undefined
      ) {
        const responded = unsettledResponseInteractionIds(tables);
        const head = promptQueueHead(tables, (id) => responded.has(id));
        const answerText = readAnswerText(routed.forSelf);
        const answersHead =
          head !== undefined &&
          answerText !== undefined &&
          answerFromText(answerText, head) !== undefined;
        if (!answersHead) {
          supersededWaiting = tasksAwaitingPerson(
            tables,
            currentRecord.state,
            new Set([deliveryId]),
          );
        }
      }
      const deliverySource = deliverySourceFromMeta(sendCommand.delivery);
      const shouldCancelParentTurn = routed.parentActions.some(
        (action) => action.kind === "cancel-turn",
      );
      const typedAnswer = routed.forChildren.some((child) => child.message !== undefined);
      const deliveryParts =
        effectiveCommand.payload.message !== undefined
          ? userPartsOf(effectiveCommand.payload.message)
          : undefined;
      if (
        (routed.forChildren.length > 0 ||
          withdrawnWorkflowAsks.length > 0 ||
          supersededWaiting.length > 0 ||
          shouldCancelParentTurn) &&
        actor.settleRelayed !== undefined
      ) {
        const settledRelayed = await actor.settleRelayed(sessionId, {
          ...(answeredWorkflowAsks.length > 0 && { answered: answeredWorkflowAsks }),
          ...((!hasSelfContent ||
            answeredWorkflowAsks.length > 0 ||
            supersededWaiting.length > 0 ||
            shouldCancelParentTurn) && {
            delivery: {
              deliveryId,
              ...(deliveryParts !== undefined && { parts: deliveryParts }),
              ...(responderPrincipal !== undefined && { principal: responderPrincipal }),
              ...(deliverySource !== undefined && { source: deliverySource }),
            },
          }),
          ...(siblingBatch !== undefined &&
            siblingBatch.deliveries.length > 0 && {
              ignoredOnCancel: siblingBatch.deliveries,
            }),
          ...(typedAnswer &&
            effectiveAuth !== undefined && {
              ...(effectiveCommand.preserveAuthAttributes !== undefined && {
                preserveAuthAttributes: effectiveCommand.preserveAuthAttributes,
              }),
              turnAuth: effectiveAuth,
            }),
          ...(supersededWaiting.length > 0 && {
            supersedeTasks: supersededWaiting.map((task) => task.id),
          }),
          ...(withdrawnWorkflowAsks.length > 0 && { withdrawn: withdrawnWorkflowAsks }),
        });
        if (settledRelayed.cancelled === true) {
          if (siblingBatch !== undefined) siblingBatch.cancelled = true;
          claimDeferred?.resolve(true);
          return {
            deliveryId,
            sessionId,
            status: "accepted",
          } as SessionCommandResult<TCommand>;
        }
      }
      for (const forward of workflowAskForwards) {
        await resumeRoutedHook(forward.control, forward.message).catch((error) => {
          if (!isRunTargetGone(error) && !isRunInactive(error)) throw error;
        });
      }
      let localChildForwardIndex = 0;
      for (const child of routed.forChildren) {
        if (child.workflowAsk !== undefined) continue;
        if (child.remote !== undefined) {
          const headers = await resolveRemoteAgentStreamHeaders({
            dynamicBinding: child.remote.dynamicBinding,
            name: child.remote.name,
            resolverId: child.remote.resolverId,
            subagentRegistry: agent.roster({}).remote,
            url: child.remote.url,
          });
          const responses = child.payload.answers.map((answer) => ({
            ...answer,
            interactionId:
              tables.interactions[answer.interactionId]?.origin?.interactionId ??
              answer.interactionId,
          }));
          await respondToRemoteAgentSession({
            auth: effectiveAuth ?? null,
            headers,
            idempotencyKey: deliveryId,
            remote: child.remote,
            responses,
          });
        } else {
          const childTarget = child.childSessionInbox ?? child.childContinuationToken;
          const mappedAnswers = child.payload.answers.map((answer) => ({
            ...answer,
            interactionId:
              tables.interactions[answer.interactionId]?.origin?.interactionId ??
              answer.interactionId,
          }));
          const forwardedDeliveryId =
            localChildForwardIndex === 0
              ? deliveryId
              : `${deliveryId}_forwarded_${String(localChildForwardIndex)}`;
          localChildForwardIndex += 1;
          const forwardedCommand: Extract<SessionCommand, { readonly kind: "send" }> = {
            auth: effectiveAuth ?? null,
            delivery:
              sendCommand.delivery !== undefined
                ? { ...sendCommand.delivery, deliveryId: forwardedDeliveryId }
                : {
                    channelKind: "subagent",
                    channelName: "subagent",
                    deliveryId: forwardedDeliveryId,
                  },
            kind: "send",
            payload: { answers: mappedAnswers },
          };
          const directChildDispatch = isRootCompiledRuntime
            ? dispatchSessionImpl
            : internalOptions.dispatchRootSession;
          let deliveredToChild = false;
          if (directChildDispatch !== undefined) {
            let targetChildSessionId =
              child.childSessionInbox?.sessionId ??
              child.payload.answers
                .map((answer) => tables.interactions[answer.interactionId]?.origin?.sessionId)
                .find((id): id is string => typeof id === "string" && id.length > 0);
            if (targetChildSessionId === undefined && child.childContinuationToken.length > 0) {
              targetChildSessionId =
                sessionIdFromCommandHookToken(child.childContinuationToken) ??
                (await resolveActiveSessionId(child.childContinuationToken).catch(
                  () => undefined,
                )) ??
                (servedAgent !== undefined
                  ? (
                      await exposedRuntime
                        .resolveContinuation(child.childContinuationToken)
                        .catch(() => undefined)
                    )?.sessionId
                  : undefined);
            }
            if (targetChildSessionId !== undefined) {
              const childResult = await directChildDispatch({
                command: forwardedCommand,
                sessionId: targetChildSessionId,
              });
              deliveredToChild = childResult.status === "accepted";
            }
          }
          if (!deliveredToChild) {
            await resumeRoutedHook(
              sessionInboxHookToken(logicalSessionToken(childTarget)),
              forwardedCommand,
            ).catch((error) => {
              if (!isRunTargetGone(error) && !isRunInactive(error)) throw error;
            });
          }
        }
      }
      for (const withdraw of withdrawnWorkflowForwards) {
        await resumeRoutedHook(withdraw.control, withdraw.message).catch((error) => {
          if (!isRunTargetGone(error) && !isRunInactive(error)) throw error;
        });
      }
      if (shouldCancelParentTurn) {
        await actor.cancel(sessionId);
        claimDeferred?.resolve(true);
        return {
          deliveryId,
          sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>;
      }
      if (routed.forChildren.length > 0 && !hasSelfContent) {
        claimDeferred?.resolve(true);
        return {
          deliveryId,
          sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>;
      }
      if (routed.forChildren.length > 0 && hasSelfContent && routed.forSelf !== undefined) {
        effectiveCommand = { ...effectiveCommand, payload: routed.forSelf };
      }
      if (supersededWaiting.length > 0) {
        const note = formatSupersededTasksContext(supersededWaiting);
        effectiveCommand = {
          ...effectiveCommand,
          payload: {
            ...effectiveCommand.payload,
            context: [note, ...(effectiveCommand.payload.context ?? [])],
          },
          turnPolicy: "steer",
        };
      }
    }
    const hasAnswersAndMessage =
      effectiveCommand.payload.answers !== undefined &&
      effectiveCommand.payload.answers.length > 0 &&
      effectiveCommand.payload.message !== undefined;
    let splitCrossPrincipal = false;
    if (hasAnswersAndMessage) {
      const effectiveAuth =
        effectiveCommand.auth !== undefined ? effectiveCommand.auth : effectiveCommand.payload.auth;
      const activeAuth = currentRecord?.auth?.current;
      if (
        currentRecord?.state !== undefined &&
        effectiveAuth !== undefined &&
        activeAuth !== undefined &&
        !samePrincipal(principalOf(effectiveAuth), principalOf(activeAuth))
      ) {
        splitCrossPrincipal = true;
      }
    }
    try {
      if (splitCrossPrincipal) {
        const { message: _droppedMsg, ...answersOnlyPayload } = effectiveCommand.payload;
        const { answers: _droppedAns, ...messageOnlyPayload } = effectiveCommand.payload;
        const answersStep = buildSendStepInput(
          { ...effectiveCommand, payload: answersOnlyPayload },
          answersDeliveryId(deliveryId),
        );
        const messageStep = buildSendStepInput(
          { ...effectiveCommand, payload: messageOnlyPayload },
          deliveryId,
        );
        const deliveredAnswers = await actor.deliver(sessionId, answersStep, {
          createIfMissing: false,
          detached: true,
        });
        if (deliveredAnswers.exit?.kind === "ended") {
          return inactiveCommandResult(command);
        }
        const deliveredMessage = await actor.deliver(sessionId, messageStep, {
          ...(channelMeta !== undefined && { channelMeta }),
          createIfMissing: false,
          detached: true,
          ...(sendCommand.idempotencyKey !== undefined && {
            idempotencyKey: sendCommand.idempotencyKey,
          }),
        });
        if (deliveredMessage.exit?.kind === "ended") {
          return inactiveCommandResult(command);
        }
        claimDeferred?.resolve(true);
        return {
          deliveryId,
          sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>;
      }
      const baseStepInput = buildSendStepInput(effectiveCommand, deliveryId);
      const stepInput =
        deliverUserStatePatch !== undefined
          ? ({ ...baseStepInput, userStatePatch: deliverUserStatePatch } as HarnessStepInput)
          : baseStepInput;
      const delivered = await actor.deliver(sessionId, stepInput, {
        ...(channelMeta !== undefined && { channelMeta }),
        createIfMissing: false,
        detached: true,
        ...(sendCommand.idempotencyKey !== undefined && {
          idempotencyKey: sendCommand.idempotencyKey,
        }),
      });
      if (delivered.exit?.kind === "ended") {
        return inactiveCommandResult(command);
      }
      claimDeferred?.resolve(true);
      return {
        deliveryId,
        sessionId,
        status: "accepted",
      } as SessionCommandResult<TCommand>;
    } catch (error) {
      if (isRunTargetGone(error) || isRunInactive(error)) {
        return inactiveCommandResult(command);
      }
      throw error;
    }
  };

  const dispatchContinuationImpl = async <TCommand extends SessionCommand>(
    input: DispatchContinuationInput<TCommand>,
  ): Promise<SessionCommandResult<TCommand>> => {
    assertAllowedContinuationToken(input.continuationToken);
    const command = identifyCommand(input.command);
    const sessionId = await resolveActiveSessionId(input.continuationToken);
    if (sessionId === undefined) return inactiveCommandResult(command);
    return await dispatchSessionImpl({ command, sessionId });
  };

  const joinContinuationOwner = async (input: RunInput, attempt: number): Promise<RunHandle> => {
    const continuationToken = input.continuationToken!;
    const conflictCommand = input.continuationConflictCommand;
    let owner: string | undefined;
    if (conflictCommand === undefined) {
      owner = await resolveActiveSessionId(continuationToken);
    } else {
      const result = await dispatchContinuationImpl({
        command: conflictCommand,
        continuationToken,
        successor: input,
      });
      if (result.status === "accepted") owner = result.sessionId;
    }
    if (owner !== undefined) {
      return sessionHandle(owner, input.delivery?.deliveryId, false);
    }
    if (attempt + 1 >= CONTINUATION_START_ATTEMPTS) {
      throw new SessionNotActiveError({ retryable: true });
    }
    await sleep(50 * (attempt + 1));
    return await startSession(input, attempt + 1);
  };

  const triggerSessionPrewarm = (
    ready: InitializedHostedActor,
    sessionId: string,
    auth: SessionAuthContext | null,
  ): void => {
    const { actor, agent, lifecycle, world } = ready;
    inflight.track(
      lifecycle
        .prewarmSandbox({
          auth,
          fallbackSandbox: () => agent.sandbox(),
          isSessionIdle: async () => {
            if (closed || actor.stepsRunning(sessionId) > 0) return false;
            const live = await readLiveSession(actor, world, sessionId, now);
            if (!live.live) return false;
            const record = live.record;
            if (record === undefined) return true;
            return activeTurnOf(record.state) === undefined && record.pendingInputs.length === 0;
          },
          isSessionLive: async () =>
            !closed && (await readLiveSession(actor, world, sessionId, now)).live,
          nodeId: options.nodeId ?? agent.nodeId,
          sessionId,
        })
        .catch((error: unknown) => {
          log.warn("WorldActor session prewarm failed; the next turn will initialize lazily", {
            error,
            sessionId,
          });
        }),
    );
  };

  const startSession = async (input: RunInput, attempt = 0): Promise<RunHandle> => {
    assertAllowedContinuationToken(input.continuationToken);
    const ready = await ensureReady();
    const {
      actor,
      agent,
      io,
      lifecycle,
      registerAdHocAdapter,
      sessionTimeoutMs,
      world,
      worldAgentKey,
    } = ready;
    const prepared = await prepareInitialEntry(
      {
        agent,
        ...(options.agentSessionRuntimeOverrides !== undefined && {
          agentSessionRuntimeOverrides: options.agentSessionRuntimeOverrides,
        }),
        ...(options.dynamicSubagentAgentConfig !== undefined && {
          dynamicSubagentAgentConfig: options.dynamicSubagentAgentConfig,
        }),
      },
      input,
    );
    const preparedInput = prepared.input;
    const { serializedContext } = prepared;
    const parentLineage = readParentLineage(serializedContext);
    const sessionAttributes =
      parentLineage.sessionId === undefined
        ? buildSessionAttributes({ serializedContext })
        : buildSubagentRootAttributes({
            identity: { nodeId: runtimeNodeId(agent) },
            parentCallId: parentLineage.callId,
            parentSessionId: parentLineage.sessionId,
            parentTurnId: parentLineage.turnId,
            rootSessionId: parentLineage.rootSessionId ?? parentLineage.sessionId,
            serializedContext,
          });
    const eveVersion = resolveInstalledEveVersion();
    const attributes = normalizeEveAttributes({
      ...sessionAttributes,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_STREAM_VERSION_ATTRIBUTE]: EVE_MESSAGE_STREAM_VERSION,
      ...(eveVersion !== undefined && { [EVE_VERSION_ATTRIBUTE]: eveVersion }),
      ...(prepared.entry.retention === 0 && { [RETENTION_ATTRIBUTE]: "0" }),
      [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(preparedInput),
      ...(parentLineage.sessionId === undefined &&
        sessionAddressAttributes(
          servedAgent === undefined || preparedInput.continuationToken === undefined
            ? preparedInput.continuationToken
            : unscopeContinuationToken(preparedInput.continuationToken, servedAgent),
        )),
      ...(servedAgent !== undefined && { [SESSION_AGENT_ATTRIBUTE]: servedAgent }),
      ...(preparedInput.externalInvocation === undefined
        ? {}
        : buildInvocationAttributes(preparedInput.externalInvocation)),
    });

    const continuationToken = preparedInput.continuationToken;
    assertAllowedContinuationToken(continuationToken);
    const hasContinuation = continuationToken !== undefined && continuationToken !== "";
    if (hasContinuation) {
      const existingOwner = await resolveActiveSessionId(continuationToken);
      if (existingOwner !== undefined) {
        return await joinContinuationOwner(preparedInput, attempt);
      }
    }

    const sessionId = mintWorldRunId(world);
    const effectiveSerializedContext =
      ownSubagentTarget !== undefined
        ? { ...serializedContext, [SUBAGENT_RUNTIME_TARGET_STATE_KEY]: ownSubagentTarget }
        : serializedContext;
    const rootSessionId =
      parentLineage.sessionId === undefined
        ? undefined
        : (parentLineage.rootSessionId ?? parentLineage.sessionId);
    const createSessionOptions: CreateSessionOptions = {
      attributes,
      fresh: true,
      initialContext: effectiveSerializedContext,
      ...(rootSessionId !== undefined && { rootSessionId }),
      runId: sessionId,
    };

    if (hasContinuation) {
      try {
        await actor.bindContinuationAlias(sessionId, continuationToken, createSessionOptions);
      } catch (error) {
        if (error instanceof ContinuationAliasConflictError) {
          await actor.end(sessionId, "continuation_conflict").catch(() => undefined);
          return await joinContinuationOwner(preparedInput, attempt);
        }
        throw error;
      }
    }
    if (isRootCompiledRuntime) {
      rememberLru(sessionSubagentTargets, sessionId, null, MAX_SESSION_OWNER_CACHE);
    }

    return await withInflightIdempotencyKey(
      sessionId,
      preparedInput.idempotencyKey,
      async (initialClaim) => {
        if (preparedInput.channelMetadata !== undefined) {
          lifecycle.setChannelMetadata(preparedInput.channelMetadata, sessionId);
        }
        if (preparedInput.parent !== undefined) {
          lifecycle.setParentSession(preparedInput.parent, sessionId);
        }
        if (preparedInput.schedule !== undefined) {
          lifecycle.setScheduleContext(preparedInput.schedule, sessionId);
        }
        if (preparedInput.toolStubs !== undefined) {
          lifecycle.setToolStubs(preparedInput.toolStubs, sessionId);
        }
        if (options.callbackBaseUrl !== undefined) {
          lifecycle.setCallbackBaseUrl(options.callbackBaseUrl, sessionId);
        }

        let channelMeta = resolveChannelMetaForRun(preparedInput, registerAdHocAdapter);
        const initialDeliveryId =
          preparedInput.delivery?.deliveryId ?? preparedInput.idempotencyKey;
        let effectiveInput = preparedInput;
        let initialUserStatePatch: Readonly<Record<string, unknown>> | undefined;
        let initialDeletedUserStateKeys: readonly string[] | undefined;
        let initialDropped = false;
        if (hasInitialDeliveryContent(preparedInput) && channelMeta !== undefined) {
          const resolvedAdapter = tryRequireAdapter(
            ready.registry,
            channelMeta.channelKey,
            sessionId,
          );
          if (resolvedAdapter !== undefined && typeof resolvedAdapter.deliver === "function") {
            const outcome = await runChannelDeliver({
              adapter: resolvedAdapter,
              auth: preparedInput.auth,
              continuationToken: preparedInput.continuationToken,
              initialState: channelMeta.statePatch,
              initiatorAuth: preparedInput.initiatorAuth,
              payload: preparedInput.input,
              sessionId,
              steeredBy: preparedInput.steeredBy,
            });
            initialUserStatePatch = outcome.userStatePatch;
            initialDeletedUserStateKeys = outcome.deletedUserStateKeys;
            initialDropped = outcome.dropped;
            if (outcome.statePatch !== undefined) {
              channelMeta = {
                ...channelMeta,
                statePatch: outcome.statePatch,
              };
            }
            if (!outcome.dropped && outcome.payload !== undefined) {
              effectiveInput = {
                ...preparedInput,
                input: mergeDeliveredPayload(preparedInput.input, outcome.payload),
              };
            }
          }
        }
        if (!initialDropped && hasInitialDeliveryContent(effectiveInput)) {
          const baseInitialStepInput = buildInitialStepInput(effectiveInput);
          const contextPatch = initialContextPatchOf(effectiveSerializedContext);
          const mergedPatch =
            contextPatch !== undefined || initialUserStatePatch !== undefined
              ? { ...contextPatch, ...initialUserStatePatch }
              : undefined;
          const stepInput =
            mergedPatch !== undefined
              ? ({ ...baseInitialStepInput, userStatePatch: mergedPatch } as HarnessStepInput)
              : baseInitialStepInput;
          await actor.deliver(sessionId, stepInput, {
            ...(channelMeta !== undefined && { channelMeta }),
            createSessionOptions,
            detached: true,
            ...(preparedInput.idempotencyKey !== undefined && {
              idempotencyKey: preparedInput.idempotencyKey,
            }),
          });
          initialClaim?.resolve(true);
        } else {
          const ts = now();
          const contextSlice = splitSessionContext(effectiveSerializedContext);
          const seededUserState = applyUserStatePatchToMap(
            contextSlice.userState,
            initialUserStatePatch,
            initialDeletedUserStateKeys,
          );
          const wakeAt = sessionTimeoutMs !== undefined ? ts + sessionTimeoutMs : undefined;
          const seededChannel: ChannelBindingRecord | undefined =
            channelMeta === undefined
              ? undefined
              : {
                  auth: preparedInput.auth,
                  channelKey: channelMeta.channelKey,
                  ...(channelMeta.continuationToken !== undefined && {
                    continuationToken: channelMeta.continuationToken,
                  }),
                  dispatchedSeq: -1,
                  state: channelMeta.statePatch ?? {},
                };
          const hasInitialHistory =
            preparedInput.input.history !== undefined && preparedInput.input.history.length > 0;
          const harnessState = hasInitialHistory
            ? {
                ...contextSlice.harnessState,
                [INITIAL_HISTORY_STATE_KEY]: preparedInput.input.history,
              }
            : contextSlice.harnessState;
          const { userState: _droppedSeededUserState, ...contextSliceRest } = contextSlice;
          const seededRecord: WorldSessionRecord = {
            ...createInitialSessionRecord(sessionId, ts, {
              ...(rootSessionId !== undefined && { rootSessionId }),
            }),
            ...contextSliceRest,
            ...(seededUserState !== undefined && { userState: seededUserState }),
            ...(harnessState !== undefined && { harnessState }),
            agentKey: worldAgentKey,
            ...(seededChannel !== undefined && { channel: seededChannel }),
            ...(wakeAt !== undefined && { idleTimeoutAt: wakeAt, wakeAt }),
          };
          await actor.seedSession(sessionId, seededRecord, {
            createOptions: createSessionOptions,
          });
          if (
            initialDropped &&
            initialDeliveryId !== undefined &&
            actor.settleControl !== undefined
          ) {
            inflight.track(
              actor.settleControl(sessionId, {
                deliveryId: initialDeliveryId,
                outcome: "ignored",
                source: preparedInput.delivery?.channelKind ?? preparedInput.adapter.kind,
              }),
            );
          }
          initialClaim?.resolve(initialDropped);
          if (wakeAt !== undefined && sessionTimeoutMs !== undefined) {
            const handle = await io.open(sessionId, false);
            if (handle !== undefined) {
              await io
                .enqueue(
                  handle,
                  {
                    agentKey: worldAgentKey,
                    eve: 1,
                    reason: "alarm",
                    sessionId,
                    wakeAt,
                  },
                  {
                    delaySeconds: Math.min(
                      MAX_QUEUE_DELAY_SECONDS,
                      Math.max(1, Math.ceil(sessionTimeoutMs / 1000)),
                    ),
                    idempotencyKey: `wake:${handle.runId}:${wakeAt}`,
                  },
                )
                .catch(() => undefined);
            }
          }
          triggerSessionPrewarm(ready, sessionId, preparedInput.auth);
        }

        return sessionHandle(sessionId, initialDeliveryId, hasContinuation ? true : undefined);
      },
    );
  };

  const baseRuntime: Runtime = {
    createSession: (input) => startSession(input),

    dispatchContinuation: dispatchContinuationImpl,

    dispatchSession: dispatchSessionImpl,

    async getEventStream(
      sessionId: string,
      streamOptions?: SessionStreamOptions,
    ): Promise<ReadableStream<SessionStreamEvent>> {
      const { actor, world } = await ensureReady();
      const follow = streamOptions?.follow !== false;
      return toAbortableReadable(
        (signal) => ({
          async *[Symbol.asyncIterator]() {
            try {
              yield* actor.stream(sessionId, {
                follow,
                signal,
                ...(streamOptions?.startIndex !== undefined && {
                  startIndex: streamOptions.startIndex,
                }),
              });
            } catch (error) {
              if (await isZeroRetentionEndedRun(world, sessionId)) {
                throw sessionExpiredError(sessionId);
              }
              throw error;
            }
          },
        }),
        streamOptions?.signal,
      );
    },

    async getLineStream(
      sessionId: string,
      streamOptions?: LineStreamOptions,
    ): Promise<ReadableStream<unknown>> {
      const { actor, world } = await ensureReady();
      if ((await actor.runIdOf(sessionId)) === undefined) {
        throw sessionNotFoundError(sessionId);
      }
      const follow = streamOptions?.follow !== false;
      const skipLiveProgress = !follow || streamOptions?.tailIndex !== undefined;
      const tailIndexPromise = follow ? undefined : streamOptions?.tailIndex;
      return toAbortableReadable(
        (signal) => ({
          async *[Symbol.asyncIterator]() {
            const maxSeq = tailIndexPromise === undefined ? undefined : await tailIndexPromise;
            try {
              for await (const entry of actor.lines(sessionId, {
                follow,
                signal,
                ...(streamOptions?.startIndex !== undefined && {
                  startIndex: streamOptions.startIndex,
                }),
              })) {
                if (skipLiveProgress && isLiveProgress(entry.line)) continue;
                if (maxSeq !== undefined && entry.seq > maxSeq) return;
                yield entry.line;
              }
            } catch (error) {
              if (await isZeroRetentionEndedRun(world, sessionId)) {
                throw sessionExpiredError(sessionId);
              }
              throw error;
            }
          },
        }),
        streamOptions?.signal,
      );
    },

    async getStreamTailIndex(sessionId: string): Promise<number> {
      return (await baseRuntime.getStreamTailInfo!(sessionId)).tailIndex;
    },

    async getStreamTailInfo(sessionId: string): Promise<SessionStreamTailInfo> {
      const { actor, world } = await ensureReady();
      try {
        const info = await actor.getStreamTailInfo(sessionId);
        if (info.version === undefined) throw sessionNotFoundError(sessionId);
        return {
          streamVersion: info.version,
          tailIndex: info.tailIndex,
        };
      } catch (error) {
        if (await isZeroRetentionEndedRun(world, sessionId)) {
          throw sessionExpiredError(sessionId);
        }
        throw error;
      }
    },

    async getStreamVersion(sessionId: string): Promise<string | undefined> {
      const { actor } = await ensureReady();
      const runId = await actor.runIdOf(sessionId);
      return runId === undefined ? undefined : EVE_MESSAGE_STREAM_VERSION;
    },

    async getTurnState(sessionId: string) {
      const { actor } = await ensureReady();
      return await actor.getTurnState(sessionId);
    },

    async hasRunnableOwner(sessionId: string): Promise<boolean> {
      const { actor, world } = await ensureReady();
      return (await readLiveSession(actor, world, sessionId, now)).live;
    },

    async prewarmSession(sessionId: string): Promise<PrewarmSessionResult> {
      const ready = await ensureReady();
      const child = await resolveChildRuntimeForSession(ready, sessionId);
      if (child !== undefined) return await child.prewarmSession!(sessionId);
      const live = await readLiveSession(ready.actor, ready.world, sessionId, now);
      if (!live.live) return { status: "no_active_session" };
      triggerSessionPrewarm(ready, sessionId, live.record?.auth?.current ?? null);
      return { status: "ready" };
    },

    async readChildBinding(sessionId: string, childSessionId: string) {
      const { actor } = await ensureReady();
      return await actor.readChildBinding(sessionId, childSessionId);
    },

    async resolveContinuation(continuationToken: string) {
      const sessionId = await resolveActiveSessionId(continuationToken);
      return sessionId === undefined ? undefined : { sessionId };
    },
  };

  const scopedBase =
    servedAgent === undefined ? baseRuntime : scopeRuntimeContinuations(baseRuntime, servedAgent);

  const exposedRuntime: HostedWorldActorRuntime = {
    ...scopedBase,
    async checkCodeUpgrade(sessionId, targetRevision) {
      const ready = await ensureReady();
      const child = await resolveChildRuntimeForSession(ready, sessionId);
      if (child !== undefined) return await child.checkCodeUpgrade(sessionId, targetRevision);
      return await ready.actor.checkCodeUpgrade(sessionId, targetRevision);
    },
    async close() {
      if (closed) return;
      closed = true;
      unregisterHostRoute();
      inFlightIdempotencyKeys.clear();
      sessionSubagentTargets.clear();
      const children = [...childRuntimes.values(), ...retiringChildRuntimes];
      childRuntimes.clear();
      retiringChildRuntimes.clear();
      await Promise.all([
        inflight.allSettled(),
        ...children.map((child) => child.close().catch(() => undefined)),
      ]);
      const initialized =
        readyPromise === undefined ? undefined : await readyPromise.catch(() => undefined);
      readyPromise = undefined;
      initializedActor = undefined;
      if (initialized !== undefined) {
        await initialized.lifecycle.close();
        await initialized.releaseWorld?.();
      }
    },
    async deliverAuthorizationCallback(sessionId, callback) {
      return await (await ensureReady()).deliverAuthCallback(sessionId, callback);
    },
    async endSession(sessionId, reason) {
      const ready = await ensureReady();
      const child = await resolveChildRuntimeForSession(ready, sessionId);
      if (child !== undefined) {
        await child.endSession(sessionId, reason);
        return;
      }
      await endSessionAndWait(ready.actor, sessionId, reason);
    },
    async handleQueueMessage(message, meta) {
      const { handleQueueMessage } = await ensureReady();
      const pending = handleQueueMessage(message, meta);
      activeQueueCalls.add(pending);
      try {
        return await pending;
      } finally {
        activeQueueCalls.delete(pending);
      }
    },
    async handleQueueRequest(request: Request): Promise<Response> {
      const { queueHandler } = await ensureReady();
      return await queueHandler(request);
    },
    idle: async () => {
      await Promise.all([
        inflight.allSettled(),
        ...[...activeQueueCalls].map((call) => call.catch(() => undefined)),
        ...[...childRuntimes.values(), ...retiringChildRuntimes].map((child) => child.idle()),
      ]);
    },
    async registerQueueHandler(): Promise<boolean> {
      const { handleQueueMessage, prefix, world } = await ensureReady();
      return registerWorldQueueHandler(world, prefix, handleQueueMessage);
    },
    stepsRunning: (sessionId) => {
      let running = initializedActor?.stepsRunning(sessionId) ?? 0;
      for (const child of childRuntimes.values()) {
        running += child.stepsRunning(sessionId);
      }
      for (const child of retiringChildRuntimes) {
        running += child.stepsRunning(sessionId);
      }
      return running;
    },
  };

  return { resolveRawContinuationAlias, runtime: exposedRuntime };
}
