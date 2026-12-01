import type { Telemetry, TelemetryOptions } from "ai";
import { context as otelContext, trace } from "#compiled/@opentelemetry/api/index.js";
import { AgentSpanIdGenerator, type AgentRun } from "#compiled/@vercel/agent-runs/index.js";
import { withCapture } from "#compiled/@vercel/agent-runs/otel.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { contextStorage, type ContextContainer } from "#context/container.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  ConversationIdKey,
  OtelTraceEnabledKey,
  ParentSessionKey,
  ParentTraceContextKey,
  SessionTraceSeedKey,
  type SessionTraceSeed,
} from "#context/keys.js";
import type { HandleEventFn } from "#harness/types.js";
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
  buildTelemetryRuntimeContext,
  snapshotInstrumentationRuntimeContext,
  type BuildTelemetryRuntimeContextInput,
} from "#instrumentation/runtime-context.js";
import {
  getInstrumentationRuntime,
  registerInstrumentationRuntime,
} from "#instrumentation/runtime-global.js";
import {
  readInstrumentationSessionContext,
  resolveInstrumentationTraceDecision,
} from "#instrumentation/session-context.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { createLogger, formatError, recordErrorOnSpan } from "#internal/logging.js";
import type { TraceContext } from "#protocol/session-events/families/session.js";
import {
  ConversationContextKey,
  resolveConversationContext,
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

export async function prepareTurnTraceContext(
  input: PrepareTurnTraceContextInput,
): Promise<TraceContext | undefined> {
  let prepared: InstrumentationTraceSeed | undefined;
  const { channelAudience, channelKind, channelType, traceSeed, ...session } = input.session;
  if (!input.sessionStarted && input.instrumentation?.prepareSessionTrace !== undefined) {
    try {
      prepared = await input.instrumentation.prepareSessionTrace({
        ...session,
        channelAudience,
        channelKind,
        channelType,
        idempotencyKey: sessionIdempotencyKey(session.sessionId),
        traceSeed,
        type: "session.started",
      });
    } catch (error) {
      prepLog.warn("instrumentation trace preparation failed", {
        boundary: "session.started",
        error: formatError(error),
      });
    }
  }
  if (input.turnId !== undefined && input.instrumentation?.prepareTurnTrace !== undefined) {
    try {
      prepared = await input.instrumentation.prepareTurnTrace({
        ...session,
        ...input.principals,
        idempotencyKey: turnIdempotencyKey(session.sessionId, input.turnId),
        sequence: input.sequence,
        turnId: input.turnId,
        type: "turn.started",
      });
    } catch (error) {
      prepLog.warn("instrumentation trace preparation failed", {
        boundary: "turn.started",
        error: formatError(error),
      });
    }
  }
  if (traceSeed === undefined && prepared?.decision !== undefined)
    contextStorage.getStore()?.set(SessionTraceSeedKey, prepared);
  return input.traceContext ?? prepared;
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
    const fwdCeiling = forwarded ? traceContentCeilingToDecision(forwarded.ceiling) : undefined;
    const inherited = readInstrumentationDecision(parentTraceContext.decision);
    const parentDecision = !isSampledTrace(parentTraceContext)
      ? ({ action: "drop" } as const)
      : fwdCeiling
        ? inherited === undefined
          ? fwdCeiling
          : intersectInstrumentationDecisions(fwdCeiling, inherited)
        : (inherited ??
          resolveTracePolicyDecision(isSampledTrace(parentTraceContext), conversation));
    const isRemote = "isRemote" in parentTraceContext && parentTraceContext.isRemote === true;
    const decision =
      forwarded || isRemote
        ? intersectInstrumentationDecisions(parentDecision, localDecision())
        : parentDecision;
    const gen = runtime?.idGenerator ?? new AgentSpanIdGenerator();
    traceSeed = {
      decision,
      ...(forwarded !== undefined && { forwardedTracePolicy: forwarded }),
      spanId: gen.allocateSpanId(),
      traceFlags: decision.action === "drop" ? 0 : parentTraceContext.traceFlags,
      traceId: isRemote ? gen.generateTraceId() : parentTraceContext.traceId,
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

const isValidSpanContext = (sc: { readonly spanId: string; readonly traceId: string }): boolean =>
  /^[0-9a-f]{32}$/u.test(sc.traceId) &&
  !/^0+$/u.test(sc.traceId) &&
  /^[0-9a-f]{16}$/u.test(sc.spanId) &&
  !/^0+$/u.test(sc.spanId);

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

  let deliveryInput: DeliverHookPayload | undefined;
  const readSessionContext = () => {
    const sc = readInstrumentationSessionContext(contextStorage.getStore() ?? ctx);
    return {
      ...sc,
      rootSessionId: sc.parent?.rootSessionId ?? boundInput.rootSessionId,
      traceSessionId,
    };
  };
  const bindHooks = (sc: ReturnType<typeof readSessionContext>) =>
    runtime.hooks.forTrace?.(
      { agentName: boundInput.agentName, ...sc.conversation },
      { ceiling: sc.forwardedTracePolicy?.ceiling },
    ) ?? runtime.hooks;
  const captureExec = () => {
    const ownsAgentSpans = runtime.ownsAgentSpans === true;
    if (runtime.otelSettings !== undefined && !ownsAgentSpans) ensureOtelIntegration();
    return {
      ownsAgentSpans,
      otelSettings: runtime.otelSettings,
      runtimeContextResolvers: runtime.runtimeContextResolvers,
      tracer: runtime.otelSettings === undefined ? undefined : trace.getTracer("eve"),
    };
  };
  const preparePreamble = (
    input: Parameters<ExecutionInstrumentation["preparePreamble"]>[0],
    sc: ReturnType<typeof readSessionContext>,
  ) =>
    prepareTurnTraceContext({
      ...input,
      instrumentation: runtime,
      principals: sc.principals,
      session: {
        agentName: boundInput.agentName,
        channelAudience: sc.conversation.audience,
        channelKind: sc.conversation.channel.kind,
        channelType: sc.instrumentation?.channelType,
        parentLineage: sc.parentLineage,
        parentTraceContext: sc.parentTraceContext,
        rootSessionId: sc.rootSessionId,
        traceSessionId: sc.traceSessionId,
        scheduleId: sc.scheduleId,
        sessionId: boundInput.sessionId,
        title: sc.title,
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
        agentName: boundInput.agentName,
        channelAudience: sc.conversation.audience,
        channelKind: sc.conversation.channel.kind,
        environment: sc.conversation.environment,
        functionId: captureExec().otelSettings?.functionId ?? boundInput.agentName,
        handleEvent: input.handleEvent,
        deliveryInput,
        hooks: bindHooks(sc),
        relayed: input.relayed,
        rootSessionId: sc.rootSessionId,
        traceSessionId: sc.traceSessionId,
        parentLineage: sc.parentLineage,
        parentTraceContext: sc.parentTraceContext,
        scheduleId: sc.scheduleId,
        sessionId: boundInput.sessionId,
        title: sc.title,
      });
    },
    prepareExecution(): SessionInstrumentation {
      const exec = captureExec();
      return {
        installAiSdkWarningLogger: ensureAiSdkWarningLogger,
        async runStep(input, execute) {
          const policyCtx = readSessionContext();
          const hooks = bindHooks(policyCtx);
          const settings = exec.otelSettings;
          const decision = resolveInstrumentationTraceDecision(
            settings,
            boundInput.agentName,
            policyCtx.conversation,
            policyCtx.traceSeed,
            readSessionTraceDecision(policyCtx.context, boundInput.sessionId),
          );
          const functionId = settings?.functionId ?? boundInput.agentName;
          let turnSpan =
            exec.tracer !== undefined &&
            !exec.ownsAgentSpans &&
            decision?.action !== "drop" &&
            input.hasInput
              ? exec.tracer.startSpan("ai.eve.turn", {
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
          if (parentCtx === undefined && exec.tracer !== undefined) {
            const stored = input.session.state?.[TURN_TRACE_STATE_KEY] as
              | { readonly spanId: string; readonly traceFlags: number; readonly traceId: string }
              | undefined;
            if (stored !== undefined)
              parentCtx = trace.setSpan(
                otelContext.active(),
                trace.wrapSpanContext({ ...stored, isRemote: true }),
              );
          }

          const sc = readSessionContext();
          const runtimeCtxSnapshot = snapshotInstrumentationRuntimeContext(sc.context);
          const { conversation } = sc;
          const defaultCap = defaultContentCapture(conversation, sc.forwardedTracePolicy?.ceiling);
          const effective =
            decision &&
            applyLiveDeliveryAudienceCeiling(
              decision,
              conversation.audience,
              sc.forwardedTracePolicy,
              conversation.environment,
            );
          const drops = decision?.action === "drop";
          const content = {
            recordInputs:
              !drops &&
              (effective?.action === "record" ? effective.recordInputs : defaultCap.recordInputs),
            recordOutputs:
              !drops &&
              (effective?.action === "record" ? effective.recordOutputs : defaultCap.recordOutputs),
          };
          const aiSdkContent =
            settings !== undefined && !exec.ownsAgentSpans ? content : aiSdkCapture(content, hooks);

          const telemetry = (tInput: {
            readonly bridgeIntegration?: Telemetry;
            readonly runtimeContext?: Readonly<Record<string, unknown>>;
          }): TelemetryOptions | undefined => {
            if (settings === undefined && tInput.bridgeIntegration === undefined) return undefined;
            const includeRuntimeContext = Object.fromEntries(
              Object.keys(tInput.runtimeContext ?? {}).map((k) => [k, true as const]),
            );
            const sanitizeEveOtelErrors =
              settings !== undefined && !(content.recordInputs && content.recordOutputs);
            const integrations = () =>
              getRegisteredTelemetryIntegrations({
                ...(exec.ownsAgentSpans && { excludeEveOtelIntegration: true }),
                sanitizeEveOtelErrors,
              });
            return {
              functionId,
              includeRuntimeContext,
              integrations:
                tInput.bridgeIntegration === undefined
                  ? sanitizeEveOtelErrors
                    ? [...integrations()]
                    : undefined
                  : [tInput.bridgeIntegration, ...integrations()],
              isEnabled: true,
              recordInputs: aiSdkContent.recordInputs,
              recordOutputs: aiSdkContent.recordOutputs,
            };
          };

          const attemptSession = {
            channelAudience: conversation.audience,
            functionId,
            rootSessionId: sc.rootSessionId,
            sessionId: boundInput.sessionId,
            traceSessionId: sc.traceSessionId,
          };

          try {
            return await otelContext.with(
              withCapture(parentCtx ?? otelContext.active(), { emit: true, ...content }),
              () =>
                execute({
                  gatewayTraceContextHeaders: createGatewayTraceContextHeaders,
                  createHandleEvent: (evInput) =>
                    createInstrumentationHandleEvent({
                      ...evInput,
                      ...attemptSession,
                      deliveryInput,
                      agentName: boundInput.agentName,
                      channelKind: conversation.channel.kind,
                      environment: conversation.environment,
                      hooks,
                      parentLineage: sc.parentLineage,
                      parentTraceContext: sc.parentTraceContext,
                      scheduleId: sc.scheduleId,
                      title: sc.title,
                    }),
                  prepareAttempt(attemptInput) {
                    const scope = attemptScopeOf(attemptSession, attemptInput);
                    const pm = new Map<string, Readonly<Record<string, unknown>>>();
                    const bridgeIntegration = createAiSdkHookBridge(
                      scope,
                      hooks,
                      runtime.runInContext,
                      attemptInput.runtimeContext,
                      attemptInput.isFrameworkTool,
                      (callId) => {
                        const m = pm.get(callId);
                        pm.delete(callId);
                        return m;
                      },
                    );
                    return {
                      onLanguageModelCallEnd: (ev) => {
                        if (ev.providerMetadata !== undefined)
                          pm.set(ev.callId, ev.providerMetadata);
                      },
                      scope,
                      telemetry: telemetry({
                        bridgeIntegration,
                        runtimeContext: attemptInput.runtimeContext,
                      }),
                    };
                  },
                  preparePreamble: (pInput) => preparePreamble(pInput, sc),
                  recordError: (err) => {
                    if (turnSpan !== undefined) recordErrorOnSpan(turnSpan, err);
                  },
                  resolveRuntimeContext: (rcInput) =>
                    buildTelemetryRuntimeContext({
                      ...rcInput,
                      capturesContent:
                        effective === undefined
                          ? defaultCap.recordInputs
                          : effective.action === "record" && effective.recordInputs,
                      context: runtimeCtxSnapshot,
                      providerResolvers: exec.runtimeContextResolvers,
                    }),
                  session,
                  setTurnId: (turnId) => turnSpan?.setAttribute("eve.turn.id", turnId),
                  telemetry: () => telemetry({}),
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
