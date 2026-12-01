import type { ModelMessage, SystemModelMessage, Telemetry, TelemetryOptions } from "ai";
import { context as otelContext, trace } from "#compiled/@opentelemetry/api/index.js";
import { AgentSpanIdGenerator, type AgentRun } from "#compiled/@vercel/agent-runs/index.js";
import { withCapture } from "#compiled/@vercel/agent-runs/otel.js";
import type {
  ChannelInstrumentationProjection,
  DeliverHookPayload,
  SessionAuthContext,
  SessionParent,
} from "#channel/types.js";
import { contextStorage, type AlsContext, type ContextContainer } from "#context/container.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  ConversationIdKey,
  InitiatorAuthKey,
  OtelTraceEnabledKey,
  ParentSessionKey,
  ParentTraceContextKey,
  SessionTraceSeedKey,
  type SessionTraceSeed,
} from "#context/keys.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import type { HandleEventFn, HarnessSession } from "#harness/types.js";
import { createAiSdkHookBridge } from "#instrumentation/ai-sdk-hook-bridge.js";
import {
  aiSdkCapture,
  ensureOtelIntegration,
  getRegisteredTelemetryIntegrations,
} from "#instrumentation/ai-sdk-telemetry.js";
import { ensureAiSdkWarningLogger } from "#instrumentation/ai-sdk-warnings.js";
import {
  sessionIdempotencyKey,
  turnIdempotencyKey,
  type InstrumentationContextRunner,
  type InstrumentationHooks,
  type InstrumentationScope,
  type InstrumentationSessionStartedEvent,
  type InstrumentationTraceContext,
  type InstrumentationTraceSeed,
  type InstrumentationTurnStartedEvent,
} from "#instrumentation/lifecycle.js";
import {
  createMemoryInstrumentation,
  type MemoryInstrumentation,
} from "#instrumentation/memory.js";
import {
  attemptScopeOf,
  createInstrumentationHandleEvent,
  type AttemptPlace,
  type CreateInstrumentationHandleEventInput,
} from "#instrumentation/native-events.js";
import {
  getInstrumentationRuntime,
  registerInstrumentationRuntime,
} from "#instrumentation/runtime-global.js";
import {
  readInstrumentationSessionContext,
  resolveInstrumentationTraceDecision,
} from "#instrumentation/session-context.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import {
  normalizeInstrumentationChannelKind,
  resolveInstrumentationProjection,
} from "#internal/instrumentation.js";
import { createLogger, formatError, recordErrorOnSpan } from "#internal/logging.js";
import type { InstrumentationChannel } from "#public/channels/index.js";
import type { InstrumentationModelStartedInput } from "#public/instrumentation/index.js";
import type { TraceContext } from "#protocol/session-events/families/session.js";
import {
  ConversationContextKey,
  resolveConversationContext,
  type ConversationContext,
} from "#shared/conversation-context.js";
import { readConversationId } from "#shared/conversation-identity.js";
import {
  applyLiveDeliveryAudienceCeiling,
  defaultContentCapture,
  formatTraceContentCeiling,
  readForwardedTraceAssertion,
  traceContentCeilingToDecision,
} from "#shared/forwarded-trace-policy.js";
import {
  intersectInstrumentationDecisions,
  readInstrumentationDecision,
  type InstrumentationDecision,
} from "#shared/instrumentation-decision.js";
import { parseJsonValue, type JsonObject, type JsonValue } from "#shared/json.js";
import {
  isSampledTrace,
  resolveTracePolicy,
  resolveTracePolicyDecision,
} from "#shared/trace-policy.js";
import { resolveTraceRootSessionId } from "#shared/trace-root.js";
import { readSessionTraceDecision } from "#tracing/eve/agent-trace-context-store.js";
import { createGatewayTraceContextHeaders } from "#tracing/eve/gateway.js";
import type { OtelHarnessSettings, RuntimeContextResolver } from "#tracing/eve/otel-declaration.js";
import type { SamplingOperation as AgentSamplingOperation } from "#tracing/eve/otel-registration.js";

export { getInstrumentationRuntime, registerInstrumentationRuntime };

const TURN_TRACE_STATE_KEY = "eve.harness.turnTrace";
const prepLog = createLogger("harness.prepare-trace-context");
const initLog = createLogger("instrumentation.session-init");
const runtimeContextLog = createLogger("harness.instrumentation-runtime-context");

export interface PrepareTurnTraceContextInput {
  readonly instrumentation?: {
    readonly prepareSessionTrace?: (
      e: InstrumentationSessionStartedEvent,
    ) => Promise<InstrumentationTraceSeed>;
    readonly prepareTurnTrace?: (
      e: InstrumentationTurnStartedEvent,
    ) => Promise<InstrumentationTraceSeed>;
  };
  readonly session: Omit<InstrumentationSessionStartedEvent, "idempotencyKey" | "type">;
  readonly principals?: Pick<
    InstrumentationTurnStartedEvent,
    "currentPrincipal" | "initiatorPrincipal"
  >;
  readonly sequence: number;
  readonly sessionStarted: boolean;
  readonly traceContext?: TraceContext;
  readonly turnId?: string;
}

const prepareTrace = async <
  TEvent extends InstrumentationSessionStartedEvent | InstrumentationTurnStartedEvent,
>(
  boundary: TEvent["type"],
  prepare: ((event: TEvent) => Promise<InstrumentationTraceSeed>) | undefined,
  event: TEvent,
): Promise<InstrumentationTraceSeed | undefined> => {
  if (prepare === undefined) return undefined;
  try {
    return await prepare(event);
  } catch (error) {
    prepLog.warn("instrumentation trace preparation failed", {
      boundary,
      error: formatError(error),
    });
    return undefined;
  }
};

export async function prepareTurnTraceContext(
  input: PrepareTurnTraceContextInput,
): Promise<TraceContext | undefined> {
  const { channelAudience, channelKind, channelType, traceSeed, ...session } = input.session;
  const instrumentation = input.instrumentation;
  const preparedSession = await prepareTrace(
    "session.started",
    input.sessionStarted ? undefined : instrumentation?.prepareSessionTrace,
    {
      ...session,
      channelAudience,
      channelKind,
      channelType,
      idempotencyKey: sessionIdempotencyKey(session.sessionId),
      traceSeed,
      type: "session.started",
    },
  );
  const turnId = input.turnId;
  const preparedTurn = await prepareTrace(
    "turn.started",
    turnId === undefined ? undefined : instrumentation?.prepareTurnTrace,
    {
      ...session,
      ...input.principals,
      idempotencyKey: turnIdempotencyKey(session.sessionId, turnId ?? ""),
      sequence: input.sequence,
      turnId: turnId ?? "",
      type: "turn.started",
    },
  );
  const prepared = preparedTurn ?? preparedSession;
  if (traceSeed === undefined && prepared?.decision !== undefined)
    contextStorage.getStore()?.set(SessionTraceSeedKey, prepared);
  return input.traceContext ?? prepared;
}

function inheritedParentDecision(
  parent: SessionTraceSeed,
  forwarded: ReturnType<typeof readForwardedTraceAssertion>,
  conversation: ConversationContext,
): InstrumentationDecision {
  if (!isSampledTrace(parent)) return { action: "drop" };
  const ceiling =
    forwarded === undefined ? undefined : traceContentCeilingToDecision(forwarded.ceiling);
  const inherited = readInstrumentationDecision(parent.decision);
  if (ceiling === undefined)
    return inherited ?? resolveTracePolicyDecision(isSampledTrace(parent), conversation);
  return inherited === undefined ? ceiling : intersectInstrumentationDecisions(ceiling, inherited);
}

export function initializeSessionInstrumentation(input: {
  readonly agentName: string;
  readonly ctx: ContextContainer;
}): InstrumentationDecision {
  const runtime = getInstrumentationRuntime();
  const parentTraceContext = input.ctx.get(ParentTraceContextKey);
  const forwarded = readForwardedTraceAssertion(parentTraceContext?.forwardedTracePolicy);
  const conversation = resolveConversationContext(
    input.ctx.get(ConversationContextKey),
    {
      channelKind: input.ctx.get(ChannelInstrumentationKey)?.kind,
      environment: resolveInstrumentationEnvironment(),
      forwardedTracePolicy: forwarded,
      principalType: input.ctx.get(AuthKey)?.principalType,
    },
    { forwardedOverridesStored: true },
  );
  const localDecision = () =>
    resolveTracePolicy(runtime?.otelSettings?.tracePolicy, {
      agentName: input.agentName,
      ...conversation,
    });

  let traceSeed: SessionTraceSeed | undefined;
  if (parentTraceContext !== undefined) {
    const remote = "isRemote" in parentTraceContext && parentTraceContext.isRemote === true;
    const parentDecision = inheritedParentDecision(parentTraceContext, forwarded, conversation);
    const decision =
      forwarded !== undefined || remote
        ? intersectInstrumentationDecisions(parentDecision, localDecision())
        : parentDecision;
    const generator = runtime?.idGenerator ?? new AgentSpanIdGenerator();
    traceSeed = {
      decision,
      ...(forwarded !== undefined && { forwardedTracePolicy: forwarded }),
      spanId: generator.allocateSpanId(),
      traceFlags: decision.action === "drop" ? 0 : parentTraceContext.traceFlags,
      traceId: remote ? generator.generateTraceId() : parentTraceContext.traceId,
    };
  } else if (runtime?.prepareSessionTrace !== undefined && runtime.idGenerator !== undefined) {
    const decision = localDecision();
    traceSeed = {
      decision,
      spanId: runtime.idGenerator.allocateSpanId(),
      traceFlags: decision.action === "record" ? 1 : 0,
      traceId: runtime.idGenerator.generateTraceId(),
    };
  }

  if (traceSeed !== undefined) {
    input.ctx.set(SessionTraceSeedKey, traceSeed);
    if (forwarded !== undefined) {
      initLog.info("resolved forwarded trace policy", {
        ceilingEffective:
          traceSeed.decision?.action === "record"
            ? formatTraceContentCeiling(traceSeed.decision)
            : "drop",
        ceilingIn: formatTraceContentCeiling(forwarded.ceiling),
        originAudience: forwarded.originAudience,
      });
      if (parentTraceContext !== undefined) {
        const resolvedParent = {
          ...parentTraceContext,
          decision: traceSeed.decision,
          traceFlags: traceSeed.traceFlags,
        };
        delete resolvedParent.forwardedTracePolicy;
        input.ctx.set(ParentTraceContextKey, resolvedParent);
      }
    }
  }
  input.ctx.set(OtelTraceEnabledKey, runtime?.prepareSessionTrace !== undefined);
  return traceSeed?.decision ?? localDecision();
}

interface InstrumentedStepSession {
  readonly sessionId: string;
  readonly state?: Readonly<Record<string, unknown>>;
}

export interface InstrumentationStepScope<TSession> {
  readonly gatewayTraceContextHeaders?: () => Record<string, string> | undefined;
  readonly createHandleEvent: (
    input: Omit<
      CreateInstrumentationHandleEventInput,
      | "agentName"
      | "channelAudience"
      | "channelKind"
      | "hooks"
      | "parentLineage"
      | "parentTraceContext"
      | "rootSessionId"
      | "traceSessionId"
      | "sessionId"
    >,
  ) => HandleEventFn | undefined;
  readonly prepareAttempt: (
    input: AttemptPlace & {
      readonly isFrameworkTool?: (name: string) => boolean;
      readonly runtimeContext?: Readonly<Record<string, unknown>>;
    },
  ) => PreparedInstrumentationAttempt;
  readonly preparePreamble: (
    input: Omit<PrepareTurnTraceContextInput, "instrumentation" | "principals" | "session">,
  ) => Promise<TraceContext | undefined>;
  readonly recordError: (error: unknown) => void;
  readonly resolveRuntimeContext: (
    input: Omit<
      BuildTelemetryRuntimeContextInput,
      "capturesContent" | "context" | "providerResolvers"
    >,
  ) => Record<string, unknown> | undefined;
  readonly session: TSession;
  readonly setTurnId: (turnId: string) => void;
  readonly telemetry: () => TelemetryOptions | undefined;
  readonly traceContext?: InstrumentationTraceContext;
}

export interface PreparedInstrumentationAttempt {
  readonly onLanguageModelCallEnd: (event: {
    readonly callId: string;
    readonly providerMetadata?: Readonly<Record<string, unknown>>;
  }) => void;
  readonly scope: InstrumentationScope;
  readonly telemetry: TelemetryOptions | undefined;
}

export interface BoundInstrumentationSession {
  readonly traceSessionId: string;
  readonly agentName: string;
  readonly rootSessionId: string;
  readonly sessionId: string;
}

export interface InstrumentationRuntime {
  readonly forceFlush: () => Promise<void>;
  readonly hooks: InstrumentationHooks;
  readonly idGenerator?: AgentSpanIdGenerator;
  readonly memoryOperations?: boolean;
  readonly ownsAgentSpans?: boolean;
  readonly prepareSessionTrace?: (
    e: InstrumentationSessionStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace?: (
    e: InstrumentationTurnStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly readTurnTraceContext?: (
    sessionId: string,
    turnId: string,
  ) => Promise<InstrumentationTraceContext | undefined>;
  readonly decision?: AgentRun["decision"];
  otelSettings: OtelHarnessSettings | undefined;
  readonly runtimeContextResolvers?: readonly RuntimeContextResolver[];
  readonly runInContext: InstrumentationContextRunner;
  readonly samplesTrace?: (traceId: string, operation?: AgentSamplingOperation) => boolean;
  readonly shutdown: () => Promise<void>;
}

export interface SessionInstrumentation {
  readonly installAiSdkWarningLogger: () => void;
  readonly runStep: <TSession extends InstrumentedStepSession, TResult>(
    input: {
      readonly environment: string;
      readonly eveVersion: string;
      readonly hasInput: boolean;
      readonly session: TSession;
    },
    execute: (scope: InstrumentationStepScope<TSession>) => Promise<TResult>,
  ) => Promise<TResult>;
}

export interface ExecutionInstrumentation {
  readonly prepareDelivery: (delivery: DeliverHookPayload) => void;
  readonly createHandleEvent: (input: {
    readonly handleEvent?: HandleEventFn;
    readonly relayed?: boolean;
  }) => HandleEventFn | undefined;
  readonly flush: () => Promise<void>;
  readonly memory?: MemoryInstrumentation;
  readonly prepareExecution: () => SessionInstrumentation;
  readonly preparePreamble: InstrumentationStepScope<never>["preparePreamble"];
}

export interface BuildTelemetryRuntimeContextInput {
  readonly attempt: number;
  readonly capturesContent: boolean;
  readonly context?: InstrumentationRuntimeContextSnapshot;
  readonly emissionState: TurnPosition;
  readonly environment: string;
  readonly modelInput: {
    readonly instructions: string | SystemModelMessage | readonly SystemModelMessage[] | undefined;
    readonly messages: readonly ModelMessage[];
  };
  readonly providerResolvers?: readonly RuntimeContextResolver[];
  readonly session: HarnessSession;
}

export interface InstrumentationRuntimeContextSnapshot {
  readonly channel?: ChannelInstrumentationProjection;
  readonly currentAuth: SessionAuthContext | null;
  readonly initiatorAuth: SessionAuthContext | null;
  readonly parent?: SessionParent;
}

function snap<T>(value: T, source: string): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parseJsonValue(value) as T;
  } catch (error) {
    runtimeContextLog.warn("dropping non-serializable instrumentation snapshot", {
      error: formatError(error),
      source,
    });
    return undefined;
  }
}

export function snapshotInstrumentationRuntimeContext(
  ctx: AlsContext | undefined,
): InstrumentationRuntimeContextSnapshot {
  const currentAuth = ctx?.get(AuthKey) ?? null;
  return {
    channel: snap(ctx?.get(ChannelInstrumentationKey), "channel.instrumentation"),
    currentAuth: snap(currentAuth, "session.auth.current") ?? null,
    initiatorAuth:
      snap(ctx?.get(InitiatorAuthKey) ?? currentAuth, "session.auth.initiator") ?? null,
    parent: snap(ctx?.get(ParentSessionKey), "session.parent"),
  };
}

const emptyModelInput = () => ({ instructions: undefined, messages: [] as ModelMessage[] });

export function buildTelemetryRuntimeContext(
  input: BuildTelemetryRuntimeContextInput,
): Record<string, unknown> | undefined {
  if (!input.providerResolvers?.length) return undefined;
  const runId = input.emissionState.runId;
  if (runId === undefined) {
    runtimeContextLog.warn("cannot resolve instrumentation context without a model run");
    return undefined;
  }
  const merged: Record<string, JsonValue> = {};
  for (const resolver of input.providerResolvers) {
    const source = "provider.runtimeContext";
    const result = resolveInstrumentationProjection({
      log: runtimeContextLog,
      source,
      invoke: () => {
        const ctx =
          input.context ?? snapshotInstrumentationRuntimeContext(contextStorage.getStore());
        const stepInput: InstrumentationModelStartedInput = {
          channel: {
            kind: normalizeInstrumentationChannelKind(ctx.channel?.kind),
            metadata: snap(ctx.channel?.metadata, "channel.metadata") ?? {},
          } as InstrumentationChannel,
          modelInput: input.capturesContent
            ? (snap(input.modelInput, "modelInput") ?? emptyModelInput())
            : emptyModelInput(),
          session: {
            auth: { current: ctx.currentAuth, initiator: ctx.initiatorAuth },
            id: input.session.sessionId,
            parent: ctx.parent,
          },
          run: { id: runId, attempt: input.attempt },
          turn:
            input.emissionState.turnId === undefined
              ? undefined
              : { id: input.emissionState.turnId, sequence: input.emissionState.sequence },
        };
        return resolver(stepInput);
      },
    });
    if (result === undefined) continue;
    for (const [key, entry] of Object.entries(result as JsonObject)) {
      if (key.startsWith("eve.")) {
        runtimeContextLog.warn("ignoring reserved instrumentation runtime context key", {
          key,
          source,
        });
        continue;
      }
      merged[key] = entry;
    }
  }
  return { ...merged, "eve.environment": input.environment };
}

const isValidSpanContext = (sc: { readonly spanId: string; readonly traceId: string }): boolean =>
  /^[0-9a-f]{32}$/u.test(sc.traceId) &&
  !/^0+$/u.test(sc.traceId) &&
  /^[0-9a-f]{16}$/u.test(sc.spanId) &&
  !/^0+$/u.test(sc.spanId);

interface StoredTurnSpan {
  readonly spanId: string;
  readonly traceFlags: number;
  readonly traceId: string;
}

interface TraceContent {
  readonly recordInputs: boolean;
  readonly recordOutputs: boolean;
}

function resolveTraceContent(
  decision: InstrumentationDecision | undefined,
  effective: InstrumentationDecision | undefined,
  fallback: TraceContent,
): TraceContent {
  const drops = decision?.action === "drop";
  const direction = (key: "recordInputs" | "recordOutputs"): boolean =>
    !drops && (effective?.action === "record" ? effective[key] : fallback[key]);
  return { recordInputs: direction("recordInputs"), recordOutputs: direction("recordOutputs") };
}

export function bindInstrumentationRuntime(
  runtime: InstrumentationRuntime | undefined,
  ctx: ContextContainer,
  boundInput: Omit<BoundInstrumentationSession, "traceSessionId">,
): ExecutionInstrumentation | undefined {
  const traceSessionId = resolveTraceRootSessionId(ctx, boundInput.sessionId);
  if (readConversationId(ctx.get(ConversationIdKey)) === undefined)
    ctx.set(
      ConversationIdKey,
      ctx.get(ParentSessionKey)?.rootSessionId ?? boundInput.rootSessionId,
    );
  if (runtime === undefined) return undefined;

  const settings = runtime.otelSettings;
  const ownsAgentSpans = runtime.ownsAgentSpans === true;
  const runtimeContextResolvers = runtime.runtimeContextResolvers;
  if (settings !== undefined && !ownsAgentSpans) ensureOtelIntegration();
  const tracer = settings === undefined ? undefined : trace.getTracer("eve");

  let deliveryInput: DeliverHookPayload | undefined;
  const readSessionContext = () => {
    const sc = readInstrumentationSessionContext(contextStorage.getStore() ?? ctx);
    return {
      ...sc,
      rootSessionId: sc.parent?.rootSessionId ?? boundInput.rootSessionId,
      traceSessionId,
    };
  };
  type SessionContext = ReturnType<typeof readSessionContext>;

  const bindHooks = (sc: SessionContext) =>
    runtime.hooks.forTrace?.(
      { agentName: boundInput.agentName, ...sc.conversation },
      { ceiling: sc.forwardedTracePolicy?.ceiling },
    ) ?? runtime.hooks;
  const sessionFields = (sc: SessionContext) => ({
    agentName: boundInput.agentName,
    channelAudience: sc.conversation.audience,
    channelKind: sc.conversation.channel.kind,
    parentLineage: sc.parentLineage,
    parentTraceContext: sc.parentTraceContext,
    rootSessionId: sc.rootSessionId,
    scheduleId: sc.scheduleId,
    sessionId: boundInput.sessionId,
    title: sc.title,
    traceSessionId: sc.traceSessionId,
  });
  const preparePreamble = (
    input: Parameters<ExecutionInstrumentation["preparePreamble"]>[0],
    sc: SessionContext,
  ) =>
    prepareTurnTraceContext({
      ...input,
      instrumentation: runtime,
      principals: sc.principals,
      session: {
        ...sessionFields(sc),
        channelType: sc.instrumentation?.channelType,
        traceSeed: sc.traceSeed,
      },
    });

  return {
    prepareDelivery(delivery) {
      deliveryInput = delivery;
    },
    flush: runtime.forceFlush,
    memory:
      runtime.memoryOperations === true
        ? createMemoryInstrumentation({
            resolveContext: () => {
              const sc = readSessionContext();
              return {
                hooks: bindHooks(sc),
                rootSessionId: sc.rootSessionId,
                traceSessionId: sc.traceSessionId,
              };
            },
            runInContext: runtime.runInContext,
            sessionId: boundInput.sessionId,
          })
        : undefined,
    preparePreamble: (input) => preparePreamble(input, readSessionContext()),
    createHandleEvent(input) {
      const sc = readSessionContext();
      return createInstrumentationHandleEvent({
        ...sessionFields(sc),
        environment: sc.conversation.environment,
        functionId: settings?.functionId ?? boundInput.agentName,
        handleEvent: input.handleEvent,
        deliveryInput,
        hooks: bindHooks(sc),
        relayed: input.relayed,
      });
    },
    prepareExecution(): SessionInstrumentation {
      return {
        installAiSdkWarningLogger: ensureAiSdkWarningLogger,
        async runStep(input, execute) {
          const sc = readSessionContext();
          const hooks = bindHooks(sc);
          const { conversation } = sc;
          const decision = resolveInstrumentationTraceDecision(
            settings,
            boundInput.agentName,
            conversation,
            sc.traceSeed,
            readSessionTraceDecision(sc.context, boundInput.sessionId),
          );
          const functionId = settings?.functionId ?? boundInput.agentName;
          let turnSpan =
            tracer !== undefined && !ownsAgentSpans && decision?.action !== "drop" && input.hasInput
              ? tracer.startSpan("ai.eve.turn", {
                  attributes: {
                    "eve.environment": input.environment,
                    "eve.session.id": input.session.sessionId,
                    "eve.version": input.eveVersion,
                    ...(functionId ? { "ai.telemetry.functionId": functionId } : undefined),
                  },
                })
              : undefined;
          const spanCtx = turnSpan?.spanContext();
          const session =
            spanCtx === undefined
              ? input.session
              : ({
                  ...input.session,
                  state: {
                    ...input.session.state,
                    [TURN_TRACE_STATE_KEY]: {
                      spanId: spanCtx.spanId,
                      traceFlags: spanCtx.traceFlags,
                      traceId: spanCtx.traceId,
                    },
                  },
                } as typeof input.session);
          let parentCtx =
            turnSpan === undefined ? undefined : trace.setSpan(otelContext.active(), turnSpan);
          if (parentCtx === undefined && tracer !== undefined) {
            const stored = input.session.state?.[TURN_TRACE_STATE_KEY] as
              | StoredTurnSpan
              | undefined;
            if (stored !== undefined)
              parentCtx = trace.setSpan(
                otelContext.active(),
                trace.wrapSpanContext({ ...stored, isRemote: true }),
              );
          }

          const runtimeCtxSnapshot = snapshotInstrumentationRuntimeContext(sc.context);
          const defaultCap = defaultContentCapture(conversation, sc.forwardedTracePolicy?.ceiling);
          const effective =
            decision &&
            applyLiveDeliveryAudienceCeiling(
              decision,
              conversation.audience,
              sc.forwardedTracePolicy,
              conversation.environment,
            );
          const content = resolveTraceContent(decision, effective, defaultCap);
          const aiSdkContent =
            settings !== undefined && !ownsAgentSpans ? content : aiSdkCapture(content, hooks);

          const telemetry = (
            bridgeIntegration?: Telemetry,
            runtimeContext?: Readonly<Record<string, unknown>>,
          ): TelemetryOptions | undefined => {
            if (settings === undefined && bridgeIntegration === undefined) return undefined;
            const sanitizeEveOtelErrors =
              settings !== undefined && !(content.recordInputs && content.recordOutputs);
            const integrations = () =>
              getRegisteredTelemetryIntegrations({
                ...(ownsAgentSpans && { excludeEveOtelIntegration: true }),
                sanitizeEveOtelErrors,
              });
            return {
              functionId,
              includeRuntimeContext: Object.fromEntries(
                Object.keys(runtimeContext ?? {}).map((key) => [key, true as const]),
              ),
              integrations:
                bridgeIntegration === undefined
                  ? sanitizeEveOtelErrors
                    ? [...integrations()]
                    : undefined
                  : [bridgeIntegration, ...integrations()],
              isEnabled: true,
              recordInputs: aiSdkContent.recordInputs,
              recordOutputs: aiSdkContent.recordOutputs,
            };
          };

          const attemptSession = { ...sessionFields(sc), functionId };

          try {
            return await otelContext.with(
              withCapture(parentCtx ?? otelContext.active(), { emit: true, ...content }),
              () =>
                execute({
                  gatewayTraceContextHeaders: createGatewayTraceContextHeaders,
                  createHandleEvent: (evInput) =>
                    createInstrumentationHandleEvent({
                      ...evInput,
                      ...sessionFields(sc),
                      environment: conversation.environment,
                      functionId,
                      deliveryInput,
                      hooks,
                    }),
                  prepareAttempt(attemptInput) {
                    const scope = attemptScopeOf(attemptSession, attemptInput);
                    const providerMetadata = new Map<string, Readonly<Record<string, unknown>>>();
                    const bridgeIntegration = createAiSdkHookBridge(
                      scope,
                      hooks,
                      runtime.runInContext,
                      attemptInput.runtimeContext,
                      attemptInput.isFrameworkTool,
                      (callId) => {
                        const metadata = providerMetadata.get(callId);
                        providerMetadata.delete(callId);
                        return metadata;
                      },
                    );
                    return {
                      onLanguageModelCallEnd: (event) => {
                        if (event.providerMetadata !== undefined)
                          providerMetadata.set(event.callId, event.providerMetadata);
                      },
                      scope,
                      telemetry: telemetry(bridgeIntegration, attemptInput.runtimeContext),
                    };
                  },
                  preparePreamble: (pInput) => preparePreamble(pInput, sc),
                  recordError: (error) => {
                    if (turnSpan !== undefined) recordErrorOnSpan(turnSpan, error);
                  },
                  resolveRuntimeContext: (rcInput) =>
                    buildTelemetryRuntimeContext({
                      ...rcInput,
                      capturesContent:
                        effective === undefined
                          ? defaultCap.recordInputs
                          : effective.action === "record" && effective.recordInputs,
                      context: runtimeCtxSnapshot,
                      providerResolvers: runtimeContextResolvers,
                    }),
                  session,
                  setTurnId: (turnId) => turnSpan?.setAttribute("eve.turn.id", turnId),
                  telemetry: () => telemetry(),
                  traceContext:
                    spanCtx && isValidSpanContext(spanCtx)
                      ? {
                          spanId: spanCtx.spanId,
                          traceFlags: spanCtx.traceFlags,
                          traceId: spanCtx.traceId,
                        }
                      : undefined,
                }),
            );
          } finally {
            turnSpan?.end();
            turnSpan = undefined;
          }
        },
      };
    },
  };
}

export const bindSessionInstrumentation = (input: {
  readonly agentName: string;
  readonly ctx: ContextContainer;
  readonly rootSessionId: string;
  readonly sessionId: string;
}): ExecutionInstrumentation | undefined =>
  bindInstrumentationRuntime(getInstrumentationRuntime(), input.ctx, input);
