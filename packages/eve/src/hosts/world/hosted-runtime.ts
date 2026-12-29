import { legacySessionAliasToken } from "#backcompat/v30-handoff/adopt-world-actor.js";
import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import { CHANNEL_SENTINEL, type CompiledChannel } from "#channel/compiled-channel.js";
import type {
  DispatchContinuationInput,
  DispatchSessionInput,
  LineStreamOptions,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  SessionStreamOptions,
} from "#channel/types.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { mergeCoreHost } from "#context/core-host.js";
import { AuthKey, SessionIdKey } from "#context/keys.js";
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
import { registerHost, type HostedRoute } from "#execution/hosts.js";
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
import { startSessionPrewarmers } from "#execution/session/step-scope/prewarm.js";
import { createStepSandboxAccess } from "#execution/session/step-scope/providers/sandbox.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import type {
  AuthorizationCallbackInput,
  HarnessStepInput,
  SubmittedAnswer,
} from "#harness/types.js";
import { isSessionEnded, resolveProcessCodeRevision } from "#hosts/fenced/actor-shared.js";
import type { ChannelDeliveryMeta } from "#hosts/fenced/session-record.js";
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
  type RuntimeStepLifecycle,
} from "#hosts/runtime/step-lifecycle.js";
import { createInflightTracker } from "#hosts/runtime/strategy-shared.js";
import { subagentAdapter, workflowCallbacks, workflowRuns } from "#hosts/runtime/workflow-host.js";
import { parseSessionCallback } from "#channel/session-callback.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { failure as turnFailure, replyText } from "#protocol/session-projection/ui-selectors.js";
import { isSubagentAdapterState, SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import { isObject } from "#shared/guards.js";
import { attachInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";
import { isRunInactive, isRunTargetGone } from "#shared/run-errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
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
  WORKFLOW_NAME,
  type CreateSessionOptions,
  type RunIo,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import type { WorldPort } from "./world-port.js";
import { resolveInstalledOrDefaultWorld, resolveOpenEventsChannel } from "./world-resolve.js";
import { createWorldAgentRuntime, type WorldAgentRuntime } from "./world-subagents.js";
import {
  createWorldActorInboxRoute,
  createWorldWorkflowToolContinuationDriver,
  parseWorldActorInboxAddress,
} from "./world-workflow-tools.js";

const log = createLogger("execution.hosted-world-actor");

const CONTINUATION_START_ATTEMPTS = 3;
const MAX_SESSION_OWNER_CACHE = 4_096;
const NON_EVENT_ADAPTER_KEYS = new Set([
  "kind",
  "deliver",
  "state",
  "onSessionTimeout",
  "turnPolicy",
  "uploadPolicy",
]);

type OpenEventsChannel = (runId: string) => (() => void) | undefined;
type WaitUntilFn = (promise: Promise<unknown>) => void;

export interface HostedWorldActorRuntimeOptions {
  readonly agent?: SessionAgent;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly callbackBaseUrl?: string;
  readonly codeRevision?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: string;
  readonly now?: () => number;
  readonly openEventsChannel?: OpenEventsChannel;
  readonly queueConsumerGroup?: string;
  readonly queueNamespace?: string;
  readonly runInRequest?: boolean;
  readonly startWorkflowToolRun?: StartWorkflowToolRun;
  readonly waitUntil?: WaitUntilFn;
  readonly world?: WorldPort;
}

export interface HostedWorldActorRuntime extends Runtime {
  close(): Promise<void>;
  deliverAuthorizationCallback(
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ): Promise<boolean>;
  handleQueueRequest(request: Request): Promise<Response>;
  registerQueueHandler(): Promise<boolean>;
}

export interface DualHostedRuntimeOptions extends HostedWorldActorRuntimeOptions {
  readonly fallbackRuntime?: Runtime | (() => Runtime);
}

export type DualHostedRuntime = HostedWorldActorRuntime;

interface InitializedHostedActor {
  readonly actor: WorldAgentRuntime;
  readonly agent: SessionAgent;
  readonly deliverAuthCallback: (
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ) => Promise<boolean>;
  readonly inboxRoute: HostedRoute;
  readonly io: RunIo;
  readonly lifecycle: RuntimeStepLifecycle;
  readonly prefix: string;
  readonly queueHandler: (request: Request) => Promise<Response>;
  readonly registerAdHocAdapter: (key: string, adapter: ChannelAdapter) => void;
  readonly registry: RuntimeChannelRegistry;
  readonly releaseWorld?: () => Promise<void>;
  readonly world: WorldPort;
}

async function readLiveSession(
  actor: WorldAgentRuntime,
  sessionId: string,
): Promise<
  | { readonly live: false }
  | { readonly live: true; readonly record: WorldSessionRecord | undefined }
> {
  try {
    const runId = await actor.runIdOf(sessionId);
    if (runId === undefined) return { live: false };
    const record = await actor.getRecord(sessionId);
    if (record !== undefined && isSessionEnded(record)) return { live: false };
    return { live: true, record };
  } catch (error) {
    if (isRunTargetGone(error) || isRunInactive(error)) return { live: false };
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

function resolveInstalledEveVersion(): string | undefined {
  const ua = createEveCoreHost().telemetry?.packageUserAgent?.();
  if (ua === undefined) return undefined;
  const slash = ua.lastIndexOf("/");
  return slash >= 0 && slash + 1 < ua.length ? ua.slice(slash + 1) : undefined;
}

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
  if (state.__eveCallback !== undefined) {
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
    ...(state.replyId !== undefined && { replyId: state.replyId }),
    replyTo: { kind: "hook", token: state.parentContinuationToken },
    subagentName: state.subagentName,
  };
}

function createHostedSubagentAdapter(): ChannelAdapter {
  return {
    ...subagentAdapter,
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
      await workflowCallbacks.notifyTurnCaller({
        caller,
        lifecycle,
        sessionId,
        settled: {
          output: replyText(ctx.view, event.data.turnId) ?? "",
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

function extractAuthorizationCallbacks(payload: unknown): readonly AuthorizationCallbackInput[] {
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
    return {
      channelKey: SUBAGENT_ADAPTER_KIND,
      ...(input.continuationToken !== undefined && {
        continuationToken: input.continuationToken,
      }),
      ...(Object.keys(mergedState).length > 0 && { statePatch: mergedState as JsonObject }),
    };
  }
  const needsChannel =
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
    (input.input.context !== undefined && input.input.context.length > 0) ||
    (input.input.history !== undefined && input.input.history.length > 0)
  );
}

function buildInitialStepInput(input: RunInput): HarnessStepInput {
  const deliveryId = input.delivery?.deliveryId ?? input.idempotencyKey;
  const parts = input.input.message !== undefined ? userPartsOf(input.input.message) : [];
  return {
    auth: input.auth,
    ...(input.input.context !== undefined &&
      input.input.context.length > 0 && { context: input.input.context }),
    ...(deliveryId !== undefined && { deliveries: [{ deliveryId, parts }] }),
    ...(input.input.history !== undefined &&
      input.input.history.length > 0 && { history: input.input.history }),
    initiator: input.initiatorAuth ?? input.auth,
    ...(input.input.message !== undefined && { message: input.input.message }),
    ...(input.input.metadata !== undefined && { metadata: input.input.metadata }),
    ...(input.input.outputSchema !== undefined && { outputSchema: input.input.outputSchema }),
    ...(input.steeredBy !== undefined &&
      input.steeredBy.length > 0 && { steeredBy: input.steeredBy }),
  };
}

function buildSendStepInput(
  command: Extract<SessionCommand, { readonly kind: "send" }>,
  deliveryId: string,
): HarnessStepInput {
  const payload = command.payload;
  const authCallbacks = extractAuthorizationCallbacks(payload);
  if (authCallbacks.length > 0 && payload.message === undefined && !payload.answers?.length) {
    return {
      authorizationCallbacks: authCallbacks,
      ...(command.auth !== undefined && { auth: command.auth }),
      deliveries: [{ deliveryId, parts: [] }],
    };
  }
  if (command.reply === true) {
    return {
      ...(command.auth !== undefined && { auth: command.auth }),
      deliveries: [{ deliveryId, parts: [], reply: true }],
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
  const parts = payload.message !== undefined ? userPartsOf(payload.message) : [];
  const stepInput: HarnessStepInput = {
    ...(answers !== undefined && { answers }),
    ...(authCallbacks.length > 0 && { authorizationCallbacks: authCallbacks }),
    ...(effectiveAuth !== undefined && { auth: effectiveAuth }),
    ...(payload.context !== undefined &&
      payload.context.length > 0 && { context: payload.context }),
    deliveries: [{ deliveryId, parts }],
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
    attachInputText(stepInput, payload.answerText),
    readClientContext(payload),
  );
}

interface HostedWorldActorRuntimeInternal {
  readonly resolveAdoptedSessionId: (sessionId: string) => Promise<string | undefined>;
  readonly runtime: HostedWorldActorRuntime;
}

export function createHostedWorldActorRuntime(
  options: HostedWorldActorRuntimeOptions = {},
): HostedWorldActorRuntime {
  return createHostedWorldActorRuntimeInternal(options).runtime;
}

function createHostedWorldActorRuntimeInternal(
  options: HostedWorldActorRuntimeOptions = {},
): HostedWorldActorRuntimeInternal {
  const now = options.now ?? Date.now;
  const servedAgent = options.compiledArtifactsSource?.agentId;
  const codeRevision = options.codeRevision ?? resolveProcessCodeRevision();
  const externalWaitUntil = options.waitUntil;
  const inflight = createInflightTracker((promise) => {
    (externalWaitUntil ?? readVercelRequestWaitUntil())?.(promise);
  });
  const adoptedSessions = new Map<string, string>();
  const rememberAdopted = (oldSessionId: string, adoptedSessionId: string): string => {
    adoptedSessions.delete(oldSessionId);
    adoptedSessions.set(oldSessionId, adoptedSessionId);
    if (adoptedSessions.size > MAX_SESSION_OWNER_CACHE) {
      const oldest = adoptedSessions.keys().next().value;
      if (oldest !== undefined) adoptedSessions.delete(oldest);
    }
    return adoptedSessionId;
  };

  let readyPromise: Promise<InitializedHostedActor> | undefined;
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
      await workflowRuns.installWorkflowVm(agent.settings.workflowVm);
      const { release: releaseWorld, world } = await resolveInstalledOrDefaultWorld(options.world);
      try {
        const specVersion = requireFencedWorld(world);
        const queueNamespace =
          options.queueNamespace ?? deriveEveWorldActorQueueNamespace(agentName);
        const openEventsChannel = await resolveOpenEventsChannel(world, options.openEventsChannel);
        const io = createRunIo({ queueNamespace, world }, specVersion);
        const prefix = queuePrefixOf(io.topic);

        let actor!: WorldAgentRuntime;
        const deliverAuthCallback = async (
          sessionId: string,
          callback: AuthorizationCallbackInput,
        ): Promise<boolean> => {
          if (!(await readLiveSession(actor, sessionId)).live) return false;
          await actor.deliver(
            sessionId,
            { authorizationCallbacks: [callback] },
            { detached: true },
          );
          return true;
        };

        const lifecycle = createRuntimeStepLifecycle({
          ...(options.callbackBaseUrl !== undefined && {
            callbackBaseUrl: options.callbackBaseUrl,
          }),
          deliverAuthorizationCallback: async (sessionId, callback) => {
            await deliverAuthCallback(sessionId, callback);
          },
          resolveChannelRuntime: () => exposedRuntime,
        });

        const channels = agent.channels?.() ?? [];
        const { registerAdHoc, registry } = createHostedChannelRegistry(channels);
        const channelHost = createActorChannelHost(registry, {
          bindContinuationAlias: async (sessionId, token) => {
            await actor.bindContinuationAlias(sessionId, token);
          },
        });
        const coreInput = toServerCoreAgentInput(
          agentConfig,
          agentName,
          lifecycle,
          options.nodeId ?? agent.nodeId,
          {
            appRoot: agent.appRoot ?? agent.hostMetadata?.appRoot,
            ...(agent.modelMetadata !== undefined && { modelMetadata: agent.modelMetadata }),
            resolveModel: agent.resolveModel,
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
          startRun:
            options.startWorkflowToolRun ??
            (retention === undefined
              ? defaultStartWorkflowToolRun
              : (runInput) => workflowRuns.startWorkflowToolRun(runInput, { retention })),
        });
        const rawTimeout =
          agentConfig.limits?.sessionTimeoutMs ?? agent.settings.limits?.sessionTimeoutMs;
        const sessionTimeoutMs = typeof rawTimeout === "number" ? rawTimeout : undefined;

        actor = createWorldAgentRuntime(coreInput, {
          agentKey: agentName,
          channelHost,
          ...(codeRevision !== undefined && { codeRevision }),
          extraContinuationDrivers: [workflowToolDriver],
          hostPorts: mergeCoreHost(createEveCoreHost(), {
            host: { stepLifecycle: lifecycle.port },
          }),
          now,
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

        const queueHandler = httpQueueHandler(world, prefix, (message, meta) =>
          actor.handleQueueMessage(message, meta),
        );
        if (options.runInRequest !== false) {
          registerWorldQueueHandler(world, prefix, (message, meta) =>
            actor.handleQueueMessage(message, meta),
          );
        }
        const inboxRoute = createWorldActorInboxRoute({
          agentKey: agentName,
          io,
          queueNamespace,
        });

        return {
          actor,
          agent,
          deliverAuthCallback,
          inboxRoute,
          io,
          lifecycle,
          prefix,
          queueHandler,
          registerAdHocAdapter: registerAdHoc,
          registry,
          releaseWorld,
          world,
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
      const sessionId = await resolveSessionId(rawSessionId);
      const { deliverAuthCallback, io } = await ensureReady();
      const handle = await io.open(sessionId, false);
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
  const unregisterHostRoute = registerHost(hostedRoute);

  const resolveAdoptedSessionId = async (sessionId: string): Promise<string | undefined> => {
    const cached = adoptedSessions.get(sessionId);
    if (cached !== undefined) return rememberAdopted(sessionId, cached);
    const { actor } = await ensureReady();
    const adopted = await actor.resolveContinuationAlias(legacySessionAliasToken(sessionId));
    return adopted === undefined ? undefined : rememberAdopted(sessionId, adopted);
  };

  const resolveSessionId = async (sessionId: string): Promise<string> => {
    const cached = adoptedSessions.get(sessionId);
    if (cached !== undefined) return rememberAdopted(sessionId, cached);
    const { actor } = await ensureReady();
    if ((await actor.runIdOf(sessionId)) !== undefined) return sessionId;
    const adopted = await actor.resolveContinuationAlias(legacySessionAliasToken(sessionId));
    return adopted === undefined ? sessionId : rememberAdopted(sessionId, adopted);
  };

  const sessionHandle = (
    sessionId: string,
    deliveryId: string | undefined,
    claimedContinuation?: boolean,
  ): RunHandle => {
    let events: ReadableStream<SessionStreamEvent> | undefined;
    return {
      get events() {
        events ??= toAbortableReadable((signal) => ({
          async *[Symbol.asyncIterator]() {
            const { actor } = await ensureReady();
            yield* actor.stream(sessionId, { follow: true, signal });
          },
        }));
        return events;
      },
      sessionId,
      ...(deliveryId !== undefined && { deliveryId }),
      ...(claimedContinuation !== undefined && { claimedContinuation }),
    };
  };

  const resolveActiveSessionId = async (token: string): Promise<string | undefined> => {
    const { actor } = await ensureReady();
    const sessionId = await actor.resolveContinuationAlias(token);
    if (sessionId === undefined) return undefined;
    return (await readLiveSession(actor, sessionId)).live ? sessionId : undefined;
  };

  const dispatchSessionImpl = async <TCommand extends SessionCommand>(
    input: DispatchSessionInput<TCommand>,
  ): Promise<SessionCommandResult<TCommand>> => {
    const sessionId = await resolveSessionId(input.sessionId);
    const command = identifyCommand(input.command);
    const { actor, lifecycle, registry } = await ensureReady();
    if (command.kind !== "send" && !(await readLiveSession(actor, sessionId)).live) {
      return inactiveCommandResult(command);
    }

    if (command.kind === "emit-data") {
      const validated = validateCustomDataPayload(
        command.data.kind,
        command.data.value,
        command.data.id === undefined ? undefined : { id: command.data.id },
      );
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
      await actor.end(sessionId, command.reason);
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "cancel") {
      await actor.cancel(sessionId, {
        ...(command.turnId !== undefined && { turnId: command.turnId }),
      });
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "clear") {
      await actor.clear(sessionId);
      return activeCommandResult(command, sessionId);
    }

    if (command.kind === "compact") {
      inflight.track(actor.compact(sessionId));
      return activeCommandResult(command, sessionId);
    }

    if (command.schedule !== undefined) {
      lifecycle.setScheduleContext(command.schedule, sessionId);
    }
    const sendCommand = command as Extract<SessionCommand, { readonly kind: "send" }>;
    const deliveryId =
      sendCommand.delivery?.deliveryId ?? sendCommand.idempotencyKey ?? `d_${crypto.randomUUID()}`;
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
                }
              : {
                  callId: sendCommand.caller.callId,
                  parentContinuationToken: sendCommand.caller.replyTo.token,
                  ...(sendCommand.caller.replyId !== undefined && {
                    replyId: sendCommand.caller.replyId,
                  }),
                  subagentName: sendCommand.caller.subagentName,
                }) as JsonObject,
          };
    if (channelMeta === undefined) {
      const record = await actor.getRecord(sessionId).catch(() => undefined);
      const binding = record?.channel;
      if (binding !== undefined && binding.retired !== true) {
        let adapter: ChannelAdapter | undefined;
        try {
          adapter = registry.require(binding.channelKey, sessionId).adapter;
        } catch {
          adapter = undefined;
        }
        if (typeof adapter?.deliver === "function") {
          const state = seedChannelState(adapter.state, binding.state);
          const { container, ctx } = buildChannelAdapterCtx({
            adapter,
            auth: sendCommand.auth ?? binding.auth,
            continuationToken: binding.continuationToken,
            sessionId,
            state,
          });
          const deliveredPayload = await contextStorage.run(container, () =>
            adapter!.deliver!(sendCommand.payload, ctx),
          );
          if (deliveredPayload !== undefined) {
            effectiveCommand = {
              ...sendCommand,
              payload: { ...sendCommand.payload, ...deliveredPayload },
            };
          }
          channelMeta = {
            channelKey: binding.channelKey,
            statePatch: JSON.parse(JSON.stringify(ctx.state)) as JsonObject,
          };
        } else if (isObject(sendCommand.payload.state)) {
          channelMeta = {
            channelKey: binding.channelKey,
            statePatch: sendCommand.payload.state as JsonObject,
          };
        }
      }
    }
    const stepInput = buildSendStepInput(effectiveCommand, deliveryId);
    try {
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
    return await startSession(input, attempt + 1);
  };

  const startSession = async (input: RunInput, attempt = 0): Promise<RunHandle> => {
    const ready = await ensureReady();
    const { actor, agent, lifecycle, registerAdHocAdapter, world } = ready;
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
    const hasContinuation = continuationToken !== undefined && continuationToken !== "";
    if (hasContinuation) {
      const existingOwner = await resolveActiveSessionId(continuationToken);
      if (existingOwner !== undefined) {
        return await joinContinuationOwner(preparedInput, attempt);
      }
    }

    const sessionId = mintWorldRunId(world);
    const rootSessionId =
      parentLineage.sessionId === undefined
        ? undefined
        : (parentLineage.rootSessionId ?? parentLineage.sessionId);
    const createSessionOptions: CreateSessionOptions = {
      attributes,
      fresh: true,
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

    const channelMeta = resolveChannelMetaForRun(preparedInput, registerAdHocAdapter);
    if (hasInitialDeliveryContent(preparedInput)) {
      const stepInput = buildInitialStepInput(preparedInput);
      await actor.deliver(sessionId, stepInput, {
        ...(channelMeta !== undefined && { channelMeta }),
        createSessionOptions,
        detached: true,
        ...(preparedInput.idempotencyKey !== undefined && {
          idempotencyKey: preparedInput.idempotencyKey,
        }),
      });
    } else if (!hasContinuation) {
      await actor.openSession(sessionId, createSessionOptions);
    }

    return sessionHandle(
      sessionId,
      preparedInput.delivery?.deliveryId ?? preparedInput.idempotencyKey,
      hasContinuation ? true : undefined,
    );
  };

  const baseRuntime: Runtime = {
    createSession: (input) => startSession(input),

    dispatchContinuation: dispatchContinuationImpl,

    dispatchSession: dispatchSessionImpl,

    async getEventStream(
      rawSessionId: string,
      streamOptions?: SessionStreamOptions,
    ): Promise<ReadableStream<SessionStreamEvent>> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      const follow = streamOptions?.follow !== false;
      return toAbortableReadable(
        (signal) =>
          actor.stream(sessionId, {
            follow,
            signal,
            ...(streamOptions?.startIndex !== undefined && {
              startIndex: streamOptions.startIndex,
            }),
          }),
        streamOptions?.signal,
      );
    },

    async getLineStream(
      rawSessionId: string,
      streamOptions?: LineStreamOptions,
    ): Promise<ReadableStream<unknown>> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      const follow = streamOptions?.follow !== false;
      const tailIndexPromise = follow ? undefined : streamOptions?.tailIndex;
      return toAbortableReadable(
        (signal) => ({
          async *[Symbol.asyncIterator]() {
            const maxSeq = tailIndexPromise === undefined ? undefined : await tailIndexPromise;
            for await (const entry of actor.lines(sessionId, {
              follow,
              signal,
              ...(streamOptions?.startIndex !== undefined && {
                startIndex: streamOptions.startIndex,
              }),
            })) {
              if (maxSeq !== undefined && entry.seq > maxSeq) return;
              yield entry.line;
            }
          },
        }),
        streamOptions?.signal,
      );
    },

    async getStreamTailIndex(rawSessionId: string): Promise<number> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      return (await actor.getStreamTailInfo(sessionId)).tailIndex;
    },

    async getStreamTailInfo(rawSessionId: string): Promise<SessionStreamTailInfo> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      const info = await actor.getStreamTailInfo(sessionId);
      return {
        ...(info.version !== undefined && { streamVersion: info.version }),
        tailIndex: info.tailIndex,
      };
    },

    async getStreamVersion(rawSessionId: string): Promise<string | undefined> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      const runId = await actor.runIdOf(sessionId);
      return runId === undefined ? undefined : EVE_MESSAGE_STREAM_VERSION;
    },

    async getTurnState(rawSessionId: string) {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      return await actor.getTurnState(sessionId);
    },

    async hasRunnableOwner(rawSessionId: string): Promise<boolean> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor } = await ensureReady();
      return (await readLiveSession(actor, sessionId)).live;
    },

    async prewarmSession(rawSessionId: string): Promise<PrewarmSessionResult> {
      const sessionId = await resolveSessionId(rawSessionId);
      const { actor, agent } = await ensureReady();
      const live = await readLiveSession(actor, sessionId);
      if (!live.live) return { status: "no_active_session" };
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, sessionId);
      ctx.set(AuthKey, live.record?.auth?.current ?? null);
      try {
        await createStepSandboxAccess(
          ctx,
          {
            compaction: {},
            continuationToken: `actor:${sessionId}`,
            sessionId,
          },
          { nodeId: agent.nodeId, sandbox: () => agent.sandbox() },
        );
        startSessionPrewarmers(ctx, "session");
      } catch (error) {
        log.warn("WorldActor session prewarm failed; the next turn will initialize lazily", {
          error,
          sessionId,
        });
      }
      return { status: "ready" };
    },

    async readChildBinding(rawSessionId: string, childSessionId: string) {
      const sessionId = await resolveSessionId(rawSessionId);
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
    async close() {
      if (closed) return;
      closed = true;
      unregisterHostRoute();
      await inflight.allSettled();
      const initialized =
        readyPromise === undefined ? undefined : await readyPromise.catch(() => undefined);
      readyPromise = undefined;
      if (initialized !== undefined) {
        await initialized.lifecycle.close();
        await initialized.releaseWorld?.();
      }
    },
    async deliverAuthorizationCallback(rawSessionId, callback) {
      const sessionId = await resolveSessionId(rawSessionId);
      return await (await ensureReady()).deliverAuthCallback(sessionId, callback);
    },
    async handleQueueRequest(request: Request): Promise<Response> {
      const { queueHandler } = await ensureReady();
      return await queueHandler(request);
    },
    async registerQueueHandler(): Promise<boolean> {
      const { actor, prefix, world } = await ensureReady();
      return registerWorldQueueHandler(world, prefix, (message, meta) =>
        actor.handleQueueMessage(message, meta),
      );
    },
  };

  return { resolveAdoptedSessionId, runtime: exposedRuntime };
}

function createRuntimeSessionHandle(
  runtime: Runtime,
  sessionId: string,
  deliveryId: string | undefined,
  claimedContinuation: boolean | undefined,
): RunHandle {
  let events: ReadableStream<SessionStreamEvent> | undefined;
  return {
    get events() {
      events ??= toAbortableReadable((signal) => ({
        async *[Symbol.asyncIterator]() {
          const readable = await runtime.getEventStream(sessionId, { follow: true, signal });
          const reader = readable.getReader();
          try {
            while (!signal.aborted) {
              const next = await reader.read();
              if (next.done) return;
              yield next.value;
            }
          } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
        },
      }));
      return events;
    },
    sessionId,
    ...(deliveryId !== undefined && { deliveryId }),
    ...(claimedContinuation !== undefined && { claimedContinuation }),
  };
}

export function createDualHostedRuntime(options: DualHostedRuntimeOptions = {}): DualHostedRuntime {
  const { resolveAdoptedSessionId, runtime: worldActor } =
    createHostedWorldActorRuntimeInternal(options);
  let fallbackPromise: Promise<Runtime> | undefined;
  const actorSessions = new Map<string, string>();

  const rememberActorTarget = (sessionId: string, targetSessionId: string): string => {
    actorSessions.delete(sessionId);
    actorSessions.set(sessionId, targetSessionId);
    if (actorSessions.size > MAX_SESSION_OWNER_CACHE) {
      const oldest = actorSessions.keys().next().value;
      if (oldest !== undefined) actorSessions.delete(oldest);
    }
    return targetSessionId;
  };

  const getFallback = (): Promise<Runtime> => {
    fallbackPromise ??= (async () => {
      if (options.fallbackRuntime !== undefined) {
        return typeof options.fallbackRuntime === "function"
          ? options.fallbackRuntime()
          : options.fallbackRuntime;
      }
      const { createLegacyWorkflowDrainRuntime } =
        await import("#backcompat/v30-handoff/legacy-drain.js");
      return createLegacyWorkflowDrainRuntime({
        ...(options.compiledArtifactsSource?.agentId !== undefined && {
          servedAgent: options.compiledArtifactsSource.agentId,
        }),
        ...(options.world !== undefined && { world: options.world }),
      });
    })();
    return fallbackPromise;
  };

  const resolveTarget = async (
    sessionId: string,
  ): Promise<
    | {
        readonly owner: "world-actor";
        readonly runtime: HostedWorldActorRuntime;
        readonly sessionId: string;
      }
    | { readonly owner: "workflow"; readonly runtime: Runtime; readonly sessionId: string }
  > => {
    const cachedActorTarget = actorSessions.get(sessionId);
    if (cachedActorTarget !== undefined) {
      rememberActorTarget(sessionId, cachedActorTarget);
      return { owner: "world-actor", runtime: worldActor, sessionId: cachedActorTarget };
    }
    const resolvedWorld = await resolveInstalledOrDefaultWorld(options.world).catch(
      () => undefined,
    );
    if (resolvedWorld !== undefined) {
      try {
        const run = await resolvedWorld.world.runs
          .get(sessionId, { resolveData: "none" })
          .catch(() => undefined);
        if (run !== undefined) {
          const workflowName = (run as { readonly workflowName?: string }).workflowName;
          if (workflowName === WORKFLOW_NAME) {
            rememberActorTarget(sessionId, sessionId);
            return { owner: "world-actor", runtime: worldActor, sessionId };
          }
          const adopted = await resolveAdoptedSessionId(sessionId).catch(() => undefined);
          if (adopted !== undefined) {
            rememberActorTarget(sessionId, adopted);
            return { owner: "world-actor", runtime: worldActor, sessionId: adopted };
          }
          return { owner: "workflow", runtime: await getFallback(), sessionId };
        }
      } finally {
        await resolvedWorld.release?.();
      }
    }
    const adopted = await resolveAdoptedSessionId(sessionId).catch(() => undefined);
    if (adopted !== undefined) {
      rememberActorTarget(sessionId, adopted);
      return { owner: "world-actor", runtime: worldActor, sessionId: adopted };
    }
    const actorVersion = await worldActor.getStreamVersion!(sessionId).catch(() => undefined);
    if (actorVersion !== undefined) {
      rememberActorTarget(sessionId, sessionId);
      return { owner: "world-actor", runtime: worldActor, sessionId };
    }
    return { owner: "workflow", runtime: await getFallback(), sessionId };
  };

  return {
    close: () => worldActor.close(),

    async createSession(input: RunInput): Promise<RunHandle> {
      const continuationToken = input.continuationToken;
      if (continuationToken !== undefined && continuationToken !== "") {
        const actorOwner = await worldActor.resolveContinuation(continuationToken);
        if (actorOwner === undefined) {
          const fallback = await getFallback();
          const legacyOwner = await fallback.resolveContinuation(continuationToken);
          if (legacyOwner !== undefined) {
            let ownerSessionId: string | undefined = legacyOwner.sessionId;
            let acceptedDeliveryId: string | undefined;
            if (input.continuationConflictCommand !== undefined) {
              const result = await fallback.dispatchContinuation({
                command: input.continuationConflictCommand,
                continuationToken,
                successor: input,
              });
              if (result.status === "accepted") {
                ownerSessionId = result.sessionId;
                acceptedDeliveryId = "deliveryId" in result ? result.deliveryId : undefined;
              } else {
                ownerSessionId = undefined;
              }
            }
            if (ownerSessionId !== undefined) {
              return createRuntimeSessionHandle(
                fallback,
                ownerSessionId,
                input.delivery?.deliveryId ?? acceptedDeliveryId,
                false,
              );
            }
          }
        }
      }
      const handle = await worldActor.createSession(input);
      rememberActorTarget(handle.sessionId, handle.sessionId);
      return handle;
    },

    async deliverAuthorizationCallback(sessionId, callback): Promise<boolean> {
      const target = await resolveTarget(sessionId);
      if (target.owner === "world-actor") {
        return await target.runtime.deliverAuthorizationCallback(target.sessionId, callback);
      }
      const fallback = target.runtime;
      const direct = (
        fallback as Partial<Pick<HostedWorldActorRuntime, "deliverAuthorizationCallback">>
      ).deliverAuthorizationCallback;
      if (typeof direct === "function") {
        return await direct.call(fallback, sessionId, callback);
      }
      if (options.fallbackRuntime !== undefined) {
        const result = await fallback.dispatchSession({
          command: { kind: "send", payload: { authorizationCallback: callback } },
          sessionId,
        });
        return result.status === "accepted";
      }
      try {
        await workflowCallbacks.resumeRunnableHook(
          sessionInboxHookToken(sessionCommandHookToken(sessionId)),
          {
            kind: "authorization-callback",
            payloads: [{ authorizationCallback: callback }],
          },
        );
        return true;
      } catch (error) {
        if (isRunTargetGone(error) || isRunInactive(error)) return false;
        throw error;
      }
    },

    async dispatchContinuation<TCommand extends SessionCommand>(
      input: DispatchContinuationInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      const actorOwner = await worldActor.resolveContinuation(input.continuationToken);
      if (actorOwner !== undefined) {
        rememberActorTarget(actorOwner.sessionId, actorOwner.sessionId);
        return await worldActor.dispatchContinuation(input);
      }
      return await (await getFallback()).dispatchContinuation(input);
    },

    async dispatchSession(input) {
      const target = await resolveTarget(input.sessionId);
      return await target.runtime.dispatchSession({ ...input, sessionId: target.sessionId });
    },

    async getEventStream(sessionId, streamOptions) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getEventStream(target.sessionId, streamOptions);
    },

    async getLineStream(sessionId, streamOptions) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getLineStream(target.sessionId, streamOptions);
    },

    async getStreamTailIndex(sessionId) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getStreamTailIndex(target.sessionId);
    },

    async getStreamTailInfo(sessionId: string): Promise<SessionStreamTailInfo> {
      const target = await resolveTarget(sessionId);
      return target.runtime.getStreamTailInfo !== undefined
        ? await target.runtime.getStreamTailInfo(target.sessionId)
        : { tailIndex: await target.runtime.getStreamTailIndex(target.sessionId) };
    },

    async getStreamVersion(sessionId) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getStreamVersion?.(target.sessionId);
    },

    async getTurnState(sessionId: string) {
      const target = await resolveTarget(sessionId);
      return target.runtime.getTurnState !== undefined
        ? await target.runtime.getTurnState(target.sessionId)
        : { caller: null, status: "idle" as const };
    },

    handleQueueRequest: (request) => worldActor.handleQueueRequest(request),

    async hasRunnableOwner(sessionId) {
      const target = await resolveTarget(sessionId);
      return (await target.runtime.hasRunnableOwner?.(target.sessionId)) ?? false;
    },

    async prewarmSession(sessionId) {
      const target = await resolveTarget(sessionId);
      return (await target.runtime.prewarmSession?.(target.sessionId)) ?? { status: "unsupported" };
    },

    async readChildBinding(sessionId, childSessionId) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.readChildBinding?.(target.sessionId, childSessionId);
    },

    registerQueueHandler: () => worldActor.registerQueueHandler(),

    async resolveContinuation(
      continuationToken: string,
      resolveOptions?: { readonly runnable?: boolean },
    ) {
      const actorOwner = await worldActor.resolveContinuation(continuationToken, resolveOptions);
      if (actorOwner !== undefined) {
        rememberActorTarget(actorOwner.sessionId, actorOwner.sessionId);
        return actorOwner;
      }
      return await (await getFallback()).resolveContinuation(continuationToken, resolveOptions);
    },
  };
}
