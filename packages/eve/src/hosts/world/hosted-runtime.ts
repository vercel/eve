import type { ChannelAdapter } from "#channel/adapter.js";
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
import { ContextContainer } from "#context/container.js";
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
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { ensureWorkflowWorldInstalled } from "#hosts/workflow-world-lifecycle.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { isObject } from "#shared/guards.js";
import { attachInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import { normalizeEveAttributes } from "#shared/normalize-attributes.js";
import { isRunInactive, isRunTargetGone } from "#shared/run-errors.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  deriveEveWorldActorQueueNamespace,
  deriveEveWorldActorQueuePrefix,
} from "./queue-namespace.js";
import {
  ContinuationAliasConflictError,
  createRunIo,
  httpQueueHandler,
  mintWorldRunId,
  registerWorldQueueHandler,
  requireFencedWorld,
  WORKFLOW_NAME,
  type CreateSessionOptions,
  type RunIo,
} from "./world-actor-io.js";
import type { WorldPort } from "./world-port.js";
import { createWorldAgentRuntime, type WorldAgentRuntime } from "./world-subagents.js";
import {
  createWorldActorInboxRoute,
  createWorldWorkflowToolContinuationDriver,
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
  readonly callbackBaseUrl?: string;
  readonly codeRevision?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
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
  readonly io: RunIo;
  readonly lifecycle: RuntimeStepLifecycle;
  readonly prefix: string;
  readonly queueHandler: (request: Request) => Promise<Response>;
  readonly registerAdHocAdapter: (key: string, adapter: ChannelAdapter) => void;
  readonly releaseWorld?: () => Promise<void>;
  readonly unregisterHostRoute: () => void;
  readonly world: WorldPort;
}

function isVercelWorld(world: WorldPort): boolean {
  const candidate = world as Partial<{
    readonly regionForRunId: unknown;
    readonly resolveLatestDeploymentId: unknown;
  }>;
  return (
    typeof candidate.regionForRunId === "function" &&
    typeof candidate.resolveLatestDeploymentId === "function"
  );
}

async function loadVercelEventsChannel(): Promise<OpenEventsChannel | undefined> {
  const candidates = [
    new URL("../../../vendor/workflow-world-vercel.js", import.meta.url).href,
    ["@workflow", "world-vercel"].join("/"),
  ];
  for (const specifier of candidates) {
    try {
      const mod = (await import(specifier)) as { readonly openEventsChannel?: unknown };
      if (typeof mod.openEventsChannel === "function") {
        const opener = mod.openEventsChannel as OpenEventsChannel;
        return (runId: string) => opener(runId);
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

async function resolveOpenEventsChannel(
  world: WorldPort,
  explicit: OpenEventsChannel | undefined,
): Promise<OpenEventsChannel | undefined> {
  if (explicit !== undefined) return explicit;
  const attached = (world as { readonly openEventsChannel?: unknown }).openEventsChannel;
  if (typeof attached === "function") {
    const opener = attached as OpenEventsChannel;
    return (runId: string) => opener(runId);
  }
  if (!isVercelWorld(world)) return undefined;
  return await loadVercelEventsChannel();
}

let vercelWaitUntilPromise: Promise<WaitUntilFn | undefined> | undefined;

function loadVercelWaitUntil(): Promise<WaitUntilFn | undefined> {
  vercelWaitUntilPromise ??= import(["@vercel", "functions"].join("/"))
    .then((mod: { readonly waitUntil?: unknown }) =>
      typeof mod.waitUntil === "function" ? (mod.waitUntil as WaitUntilFn) : undefined,
    )
    .catch(() => undefined);
  return vercelWaitUntilPromise;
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

function createHostedChannelRegistry(channels: readonly ResolvedChannelDefinition[]): {
  readonly registerAdHoc: (key: string, adapter: ChannelAdapter) => void;
  readonly registry: RuntimeChannelRegistry;
} {
  const byKey = new Map<string, CompiledChannel<any, any, any>>();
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
  if (options.agent !== undefined) {
    return { agent: options.agent };
  }
  if (options.compiledArtifactsSource !== undefined) {
    return {
      compiledArtifactsSource: options.compiledArtifactsSource,
      ...(options.nodeId !== undefined && { nodeId: options.nodeId }),
    };
  }
  if (readBundledCompiledArtifacts() !== null) {
    return {
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      ...(options.nodeId !== undefined && { nodeId: options.nodeId }),
    };
  }
  throw new Error(
    "createHostedWorldActorRuntime requires either `compiledArtifactsSource`, `agent`, or bundled compiled artifacts.",
  );
}

async function resolveHostedWorld(
  explicit: WorldPort | undefined,
): Promise<{ readonly release?: () => Promise<void>; readonly world: WorldPort }> {
  if (explicit !== undefined) return { world: explicit };
  await ensureWorkflowWorldInstalled().catch(() => undefined);
  try {
    const installed = (await workflowRuns.getInstalledWorld()) as WorldPort;
    if (installed !== undefined && installed !== null) {
      return { world: installed };
    }
  } catch {
    const acquired = await workflowRuns.acquireDefaultWorld();
    return { release: acquired.release, world: acquired.world };
  }
  const acquired = await workflowRuns.acquireDefaultWorld();
  return { release: acquired.release, world: acquired.world };
}

function resolveChannelMetaForRun(
  input: RunInput,
  registerAdHocAdapter: (key: string, adapter: ChannelAdapter) => void,
): ChannelDeliveryMeta | undefined {
  const needsChannel = hasAdapterEventHandlers(input.adapter) || input.input.state !== undefined;
  if (!needsChannel) return undefined;
  const channelKey = input.channelName ?? input.adapter.kind;
  registerAdHocAdapter(channelKey, input.adapter);
  return {
    channelKey,
    ...(input.continuationToken !== undefined && {
      continuationToken: input.continuationToken,
    }),
    ...(isObject(input.input.state) && { state: input.input.state }),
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
  const deliveryId = input.idempotencyKey ?? input.delivery?.deliveryId;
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

export function createHostedWorldActorRuntime(
  options: HostedWorldActorRuntimeOptions = {},
): HostedWorldActorRuntime {
  const now = options.now ?? Date.now;
  const servedAgent = options.compiledArtifactsSource?.agentId;
  const codeRevision = options.codeRevision ?? resolveProcessCodeRevision();
  let externalWaitUntil: WaitUntilFn | undefined = options.waitUntil;
  const inflight = createInflightTracker((promise) => {
    externalWaitUntil?.(promise);
  });

  let readyPromise: Promise<InitializedHostedActor> | undefined;
  let closed = false;

  const ensureReady = (): Promise<InitializedHostedActor> => {
    if (closed) {
      return Promise.reject(new Error("Hosted WorldActor runtime has been closed."));
    }
    readyPromise ??= (async () => {
      if (externalWaitUntil === undefined) {
        externalWaitUntil = await loadVercelWaitUntil();
      }
      const runtimeConfig = resolveSessionRuntimeConfig(options);
      const agent =
        runtimeConfig.agent ??
        (await resolveSessionAgentFromSource({
          compiledArtifactsSource: runtimeConfig.compiledArtifactsSource,
          nodeId: runtimeConfig.nodeId,
        }));
      const agentConfig = agent.config;
      if (agentConfig === undefined) {
        throw new Error(
          `Agent "${agent.name ?? agent.id}" has no RuntimeAgentDefinition config for WorldActor execution.`,
        );
      }
      const agentName = agent.name ?? agent.id;
      const { release: releaseWorld, world } = await resolveHostedWorld(options.world);
      try {
        const specVersion = requireFencedWorld(world);
        const queueNamespace =
          options.queueNamespace ?? deriveEveWorldActorQueueNamespace(agentName);
        const prefix =
          options.queueNamespace !== undefined
            ? `__${options.queueNamespace}_wkf_workflow_`
            : deriveEveWorldActorQueuePrefix(agentName);
        const openEventsChannel = await resolveOpenEventsChannel(world, options.openEventsChannel);
        const io = createRunIo({ queueNamespace, world }, specVersion);

        let actor!: WorldAgentRuntime;
        const deliverAuthCallback = async (
          sessionId: string,
          callback: AuthorizationCallbackInput,
        ): Promise<boolean> => {
          const runId = await actor.runIdOf(sessionId);
          if (runId === undefined) return false;
          const record = await actor.getRecord(sessionId);
          if (record !== undefined && isSessionEnded(record)) return false;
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
        const channelHost = createActorChannelHost(registry);
        const coreInput = toServerCoreAgentInput(
          agentConfig,
          agentName,
          lifecycle,
          options.nodeId ?? agent.nodeId,
          {
            appRoot: agent.appRoot ?? agent.hostMetadata?.appRoot,
            resolveModel: agent.resolveModel,
            workflowTools: true,
          },
        );
        const workflowToolDriver = createWorldWorkflowToolContinuationDriver({
          startRun: options.startWorkflowToolRun ?? defaultStartWorkflowToolRun,
        });
        const rawTimeout =
          agentConfig.limits?.sessionTimeoutMs ?? agent.settings.limits?.sessionTimeoutMs;
        const sessionTimeoutMs = typeof rawTimeout === "number" ? rawTimeout : undefined;

        actor = createWorldAgentRuntime(coreInput, {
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
        const inboxRoute = createWorldActorInboxRoute({ io });
        const hostedRoute: HostedRoute = {
          cancelRun: (runId, reason) => inboxRoute.cancelRun(runId, reason),
          async deliver(token, payload) {
            const inboxResult = await inboxRoute.deliver(token, payload);
            if (inboxResult !== undefined) return inboxResult;
            if (!isSignInCallbackToken(token)) return undefined;
            const sessionId = extractSessionIdFromAuthHookToken(token);
            if (sessionId === undefined) return undefined;
            const handle = await io.open(sessionId, false);
            if (handle === undefined) return undefined;
            const callbacks = extractAuthorizationCallbacks(payload);
            if (callbacks.length === 0) return "delivered";
            for (const callback of callbacks) {
              const delivered = await deliverAuthCallback(sessionId, callback);
              if (!delivered) return "gone";
            }
            return "delivered";
          },
          runEnded: (runId) => inboxRoute.runEnded(runId),
        };
        const unregisterHostRoute = registerHost(hostedRoute);

        return {
          actor,
          agent,
          io,
          lifecycle,
          prefix,
          queueHandler,
          registerAdHocAdapter: registerAdHoc,
          releaseWorld,
          unregisterHostRoute,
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
    const record = await actor.getRecord(sessionId).catch((error: unknown) => {
      if (isRunTargetGone(error)) return undefined;
      throw error;
    });
    if (record !== undefined && isSessionEnded(record)) return undefined;
    return sessionId;
  };

  const dispatchSessionImpl = async <TCommand extends SessionCommand>(
    input: DispatchSessionInput<TCommand>,
  ): Promise<SessionCommandResult<TCommand>> => {
    const { sessionId } = input;
    const command = identifyCommand(input.command);
    const { actor, lifecycle } = await ensureReady();
    let runId: string | undefined;
    let record: Awaited<ReturnType<WorldAgentRuntime["getRecord"]>>;
    try {
      runId = await actor.runIdOf(sessionId);
      if (runId === undefined) return inactiveCommandResult(command);
      record = await actor.getRecord(sessionId);
    } catch (error) {
      if (isRunTargetGone(error) || isRunInactive(error)) {
        return inactiveCommandResult(command);
      }
      throw error;
    }
    if (record !== undefined && isSessionEnded(record)) {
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
    const deliveryId =
      command.idempotencyKey ?? command.delivery?.deliveryId ?? `d_${crypto.randomUUID()}`;
    const stepInput = buildSendStepInput(command, deliveryId);
    try {
      const delivered = await actor.deliver(sessionId, stepInput, { detached: true });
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
    const prepared = await prepareInitialEntry({ agent }, input);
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
    const createSessionOptions: CreateSessionOptions = { attributes, runId: sessionId };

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
      });
    } else if (!hasContinuation) {
      await actor.openSession(sessionId, createSessionOptions);
    }

    return sessionHandle(
      sessionId,
      preparedInput.idempotencyKey ?? preparedInput.delivery?.deliveryId,
      hasContinuation ? true : undefined,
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
      const { actor } = await ensureReady();
      let follow = streamOptions?.follow !== false;
      if (follow) {
        const record = await actor.getRecord(sessionId).catch((error: unknown) => {
          if (isRunTargetGone(error)) return undefined;
          throw error;
        });
        if (record !== undefined && isSessionEnded(record)) {
          follow = false;
        }
      }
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
      sessionId: string,
      streamOptions?: LineStreamOptions,
    ): Promise<ReadableStream<unknown>> {
      const { actor } = await ensureReady();
      let follow = streamOptions?.follow !== false;
      if (follow) {
        const record = await actor.getRecord(sessionId).catch((error: unknown) => {
          if (isRunTargetGone(error)) return undefined;
          throw error;
        });
        if (record !== undefined && isSessionEnded(record)) {
          follow = false;
        }
      }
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

    async getStreamTailIndex(sessionId: string): Promise<number> {
      const { actor } = await ensureReady();
      return (await actor.getStreamTailInfo(sessionId)).tailIndex;
    },

    async getStreamTailInfo(sessionId: string): Promise<SessionStreamTailInfo> {
      const { actor } = await ensureReady();
      const info = await actor.getStreamTailInfo(sessionId);
      return {
        ...(info.version !== undefined && { streamVersion: info.version }),
        tailIndex: info.tailIndex,
      };
    },

    async getStreamVersion(sessionId: string): Promise<string | undefined> {
      const { actor } = await ensureReady();
      const runId = await actor.runIdOf(sessionId);
      if (runId === undefined) return undefined;
      const info = await actor.getStreamTailInfo(sessionId);
      return info.version ?? EVE_MESSAGE_STREAM_VERSION;
    },

    async getTurnState(sessionId: string) {
      const { actor } = await ensureReady();
      return await actor.getTurnState(sessionId);
    },

    async hasRunnableOwner(sessionId: string): Promise<boolean> {
      const { actor } = await ensureReady();
      const runId = await actor.runIdOf(sessionId).catch((error: unknown) => {
        if (isRunTargetGone(error)) return undefined;
        throw error;
      });
      if (runId === undefined) return false;
      const record = await actor.getRecord(sessionId).catch((error: unknown) => {
        if (isRunTargetGone(error)) return undefined;
        throw error;
      });
      return record === undefined || !isSessionEnded(record);
    },

    async prewarmSession(sessionId: string): Promise<PrewarmSessionResult> {
      const { actor, agent } = await ensureReady();
      const runId = await actor.runIdOf(sessionId).catch((error: unknown) => {
        if (isRunTargetGone(error)) return undefined;
        throw error;
      });
      if (runId === undefined) return { status: "no_active_session" };
      const record = await actor.getRecord(sessionId).catch((error: unknown) => {
        if (isRunTargetGone(error)) return undefined;
        throw error;
      });
      if (record !== undefined && isSessionEnded(record)) {
        return { status: "no_active_session" };
      }
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, sessionId);
      ctx.set(AuthKey, record?.auth?.current ?? null);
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
    async close() {
      if (closed) return;
      closed = true;
      await inflight.allSettled();
      const initialized =
        readyPromise === undefined ? undefined : await readyPromise.catch(() => undefined);
      readyPromise = undefined;
      if (initialized !== undefined) {
        initialized.unregisterHostRoute();
        await initialized.lifecycle.close();
        await initialized.releaseWorld?.();
      }
    },
    async deliverAuthorizationCallback(sessionId, callback) {
      const { actor } = await ensureReady();
      const runId = await actor.runIdOf(sessionId);
      if (runId === undefined) return false;
      const record = await actor.getRecord(sessionId);
      if (record !== undefined && isSessionEnded(record)) return false;
      await actor.deliver(sessionId, { authorizationCallbacks: [callback] }, { detached: true });
      return true;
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

  return exposedRuntime;
}

export function createDualHostedRuntime(options: DualHostedRuntimeOptions = {}): DualHostedRuntime {
  const worldActor = createHostedWorldActorRuntime(options);
  let fallbackPromise: Promise<Runtime> | undefined;
  const sessionOwners = new Map<string, "world-actor" | "workflow">();

  const rememberOwner = (sessionId: string, owner: "world-actor" | "workflow") => {
    sessionOwners.delete(sessionId);
    sessionOwners.set(sessionId, owner);
    if (sessionOwners.size > MAX_SESSION_OWNER_CACHE) {
      const oldest = sessionOwners.keys().next().value;
      if (oldest !== undefined) sessionOwners.delete(oldest);
    }
  };

  const getFallback = (): Promise<Runtime> => {
    fallbackPromise ??= (async () => {
      if (options.fallbackRuntime !== undefined) {
        return typeof options.fallbackRuntime === "function"
          ? options.fallbackRuntime()
          : options.fallbackRuntime;
      }
      const createWorkflowRuntime = await workflowRuns.loadCreateWorkflowRuntime();
      return options.compiledArtifactsSource !== undefined
        ? createWorkflowRuntime({
            compiledArtifactsSource: options.compiledArtifactsSource,
            ...(options.nodeId !== undefined && { nodeId: options.nodeId }),
          })
        : createWorkflowRuntime();
    })();
    return fallbackPromise;
  };

  const classifySession = async (sessionId: string): Promise<"world-actor" | "workflow"> => {
    const cached = sessionOwners.get(sessionId);
    if (cached !== undefined) {
      rememberOwner(sessionId, cached);
      return cached;
    }
    let world: WorldPort | undefined = options.world;
    if (world === undefined) {
      await ensureWorkflowWorldInstalled().catch(() => undefined);
      try {
        world = (await workflowRuns.getInstalledWorld()) as WorldPort;
      } catch {
        world = undefined;
      }
    }
    if (world !== undefined) {
      const run = await world.runs.get(sessionId, { resolveData: "none" }).catch(() => undefined);
      if (run !== undefined) {
        const workflowName = (run as { readonly workflowName?: string }).workflowName;
        const owner: "world-actor" | "workflow" =
          workflowName === WORKFLOW_NAME ? "world-actor" : "workflow";
        rememberOwner(sessionId, owner);
        return owner;
      }
    }
    const actorVersion = await worldActor.getStreamVersion!(sessionId).catch(() => undefined);
    if (actorVersion !== undefined) {
      rememberOwner(sessionId, "world-actor");
      return "world-actor";
    }
    return "workflow";
  };

  return {
    close: () => worldActor.close(),

    async createSession(input: RunInput): Promise<RunHandle> {
      const handle = await worldActor.createSession(input);
      rememberOwner(handle.sessionId, "world-actor");
      return handle;
    },

    deliverAuthorizationCallback: (sessionId, callback) =>
      worldActor.deliverAuthorizationCallback(sessionId, callback),

    async dispatchContinuation<TCommand extends SessionCommand>(
      input: DispatchContinuationInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      const actorOwner = await worldActor.resolveContinuation(input.continuationToken);
      if (actorOwner !== undefined) {
        rememberOwner(actorOwner.sessionId, "world-actor");
        return await worldActor.dispatchContinuation(input);
      }
      return await (await getFallback()).dispatchContinuation(input);
    },

    async dispatchSession<TCommand extends SessionCommand>(
      input: DispatchSessionInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      if ((await classifySession(input.sessionId)) === "world-actor") {
        return await worldActor.dispatchSession(input);
      }
      return await (await getFallback()).dispatchSession(input);
    },

    async getEventStream(sessionId: string, streamOptions?: SessionStreamOptions) {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.getEventStream(sessionId, streamOptions);
      }
      return await (await getFallback()).getEventStream(sessionId, streamOptions);
    },

    async getLineStream(sessionId: string, streamOptions?: LineStreamOptions) {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.getLineStream(sessionId, streamOptions);
      }
      return await (await getFallback()).getLineStream(sessionId, streamOptions);
    },

    async getStreamTailIndex(sessionId: string): Promise<number> {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.getStreamTailIndex(sessionId);
      }
      return await (await getFallback()).getStreamTailIndex(sessionId);
    },

    async getStreamTailInfo(sessionId: string): Promise<SessionStreamTailInfo> {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.getStreamTailInfo!(sessionId);
      }
      const fb = await getFallback();
      if (fb.getStreamTailInfo !== undefined) {
        return await fb.getStreamTailInfo(sessionId);
      }
      return { tailIndex: await fb.getStreamTailIndex(sessionId) };
    },

    async getStreamVersion(sessionId: string): Promise<string | undefined> {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.getStreamVersion!(sessionId);
      }
      return await (await getFallback()).getStreamVersion?.(sessionId);
    },

    async getTurnState(sessionId: string) {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.getTurnState!(sessionId);
      }
      const fb = await getFallback();
      if (fb.getTurnState !== undefined) return await fb.getTurnState(sessionId);
      return { caller: null, status: "idle" as const };
    },

    handleQueueRequest: (request) => worldActor.handleQueueRequest(request),

    async hasRunnableOwner(sessionId: string): Promise<boolean> {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.hasRunnableOwner!(sessionId);
      }
      return (await (await getFallback()).hasRunnableOwner?.(sessionId)) ?? false;
    },

    async prewarmSession(sessionId: string): Promise<PrewarmSessionResult> {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.prewarmSession!(sessionId);
      }
      return (await (await getFallback()).prewarmSession?.(sessionId)) ?? { status: "unsupported" };
    },

    async readChildBinding(sessionId: string, childSessionId: string) {
      if ((await classifySession(sessionId)) === "world-actor") {
        return await worldActor.readChildBinding!(sessionId, childSessionId);
      }
      return await (await getFallback()).readChildBinding?.(sessionId, childSessionId);
    },

    registerQueueHandler: () => worldActor.registerQueueHandler(),

    async resolveContinuation(
      continuationToken: string,
      resolveOptions?: { readonly runnable?: boolean },
    ) {
      const actorOwner = await worldActor.resolveContinuation(continuationToken, resolveOptions);
      if (actorOwner !== undefined) {
        rememberOwner(actorOwner.sessionId, "world-actor");
        return actorOwner;
      }
      const legacyOwner = await (
        await getFallback()
      ).resolveContinuation(continuationToken, resolveOptions);
      if (legacyOwner !== undefined) {
        rememberOwner(legacyOwner.sessionId, "workflow");
      }
      return legacyOwner;
    },
  };
}
