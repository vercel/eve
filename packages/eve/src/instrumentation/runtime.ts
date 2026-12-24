import type { DeliverHookPayload } from "#channel/types.js";
import type { Telemetry, TelemetryOptions } from "ai";
import { context as otelContext, trace } from "@opentelemetry/api";

import type {
  InstrumentationContextRunner,
  InstrumentationHooks,
  InstrumentationSessionStartedEvent,
  InstrumentationTraceContext,
  InstrumentationTraceSeed,
  InstrumentationTurnStartedEvent,
} from "#instrumentation/lifecycle.js";
import {
  buildTelemetryRuntimeContext,
  snapshotInstrumentationRuntimeContext,
} from "#instrumentation/runtime-context.js";
import {
  ensureOtelIntegration,
  getRegisteredTelemetryIntegrations,
} from "#instrumentation/ai-sdk-telemetry.js";
import type {
  UnfilteredModelCallEnd,
  UnfilteredModelCallStart,
} from "#instrumentation/ai-sdk-hook-bridge.js";
import {
  attemptScopeOf,
  createInstrumentationHandleEvent,
} from "#instrumentation/native-events.js";
import type { HandleEventFn, SessionInstrumentation, StepInstrumentation } from "#harness/types.js";
import { recordErrorOnSpan } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";
import { prepareTurnTraceContext } from "#instrumentation/prepare-trace-context.js";
import type {
  OtelHarnessSettings,
  RuntimeContextResolver,
} from "#instrumentation/tracing/eve/otel-declaration.js";
import type { AgentSpanIdGenerator } from "@vercel/agent-runs";
import type { ContextReader } from "#context/key.js";
import type { ContextContainer } from "#context/container.js";
import { createInstrumentationScopeSnapshotSync } from "#instrumentation/scope-snapshot.js";
import {
  createMemoryInstrumentation,
  type MemoryInstrumentation,
} from "#instrumentation/memory.js";
import { ConversationIdKey, ParentSessionKey } from "#context/keys.js";
import { withCapture } from "@vercel/agent-runs/otel";
import type { AgentRun } from "@vercel/agent-runs";
import type { SamplingOperation as AgentSamplingOperation } from "#instrumentation/tracing/eve/otel-registration.js";
import { readInstrumentationSessionContext } from "#instrumentation/session-context.js";
import { readSessionTraceDecision } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import {
  fallbackTelemetryForContentCapture,
  resolveDefaultContentCapture,
  resolveInstrumentationTraceDecision,
} from "#instrumentation/content-policy.js";
import {
  applyLiveDeliveryAudienceCeiling,
  shouldSuppressGatewayTranscripts,
} from "#shared/trace-policy.js";
import { readConversationId } from "#context/conversation-identity.js";
import { resolveTraceRootSessionId } from "#context/trace-root.js";
import {
  getInstrumentationRuntime,
  registerInstrumentationRuntime,
} from "#instrumentation/runtime-global.js";
import { initializeSessionInstrumentation } from "#instrumentation/session-init.js";
import { ensureAiSdkWarningLogger } from "#instrumentation/ai-sdk-warnings.js";
import { createGatewayTraceContextHeaders } from "#instrumentation/tracing/eve/gateway.js";

export { getInstrumentationRuntime, registerInstrumentationRuntime };
export { initializeSessionInstrumentation };
const TURN_TRACE_STATE_KEY = "eve.harness.turnTrace";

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
    event: InstrumentationSessionStartedEvent,
    ctx?: ContextReader,
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace?: (
    event: InstrumentationTurnStartedEvent,
    ctx?: ContextReader,
  ) => Promise<InstrumentationTraceSeed>;
  readonly readTurnTraceContext?: (
    sessionId: string,
    turnId: string,
    ctx?: ContextReader,
  ) => Promise<InstrumentationTraceContext | undefined>;
  readonly decision?: AgentRun["decision"];
  otelSettings: OtelHarnessSettings | undefined;
  readonly runtimeContextResolvers?: readonly RuntimeContextResolver[];
  readonly runInContext: InstrumentationContextRunner;
  readonly samplesTrace?: (traceId: string, operation?: AgentSamplingOperation) => boolean;
  readonly shutdown: () => Promise<void>;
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
  readonly preparePreamble: StepInstrumentation<never>["preparePreamble"];
}

export function bindInstrumentationRuntime(
  runtime: InstrumentationRuntime | undefined,
  ctx: ContextContainer,
  boundInput: Omit<BoundInstrumentationSession, "traceSessionId">,
): ExecutionInstrumentation | undefined {
  const boundSession: BoundInstrumentationSession = {
    ...boundInput,
    traceSessionId: resolveTraceRootSessionId(ctx, boundInput.sessionId),
  };
  if (readConversationId(ctx.get(ConversationIdKey)) === undefined) {
    ctx.set(
      ConversationIdKey,
      ctx.get(ParentSessionKey)?.rootSessionId ?? boundSession.rootSessionId,
    );
  }
  if (runtime === undefined) return undefined;
  let deliveryInput: DeliverHookPayload | undefined;
  const baseHooks = runtime.hooks;
  const traceSessionId = boundSession.traceSessionId;
  const readSessionContext = () => {
    const sessionContext = readInstrumentationSessionContext(ctx);
    return {
      ...sessionContext,
      rootSessionId: sessionContext.parent?.rootSessionId ?? boundSession.rootSessionId,
      traceSessionId,
    };
  };
  const boundRunInContext: InstrumentationContextRunner = (operation, execute, runCtx) =>
    runtime.runInContext(operation, execute, runCtx ?? ctx);
  const bindHooks = (sessionContext: ReturnType<typeof readSessionContext>) => {
    const snapshot = createInstrumentationScopeSnapshotSync({
      agentName: boundSession.agentName,
      context: sessionContext.context,
      conversation: sessionContext.conversation,
      persistedSessionDecision: readSessionTraceDecision(
        sessionContext.context,
        boundSession.sessionId,
      ),
    });
    return (
      baseHooks.forTrace?.(
        { agentName: boundSession.agentName, ...sessionContext.conversation },
        { ceiling: sessionContext.forwardedTracePolicy?.ceiling, snapshot },
      ) ?? baseHooks
    );
  };
  const captureExecutionRuntime = () => {
    const otelSettings = runtime.otelSettings;
    const ownsAgentSpans = runtime.ownsAgentSpans === true;
    return {
      ownsAgentSpans,
      otelSettings,
      runtimeContextResolvers: runtime.runtimeContextResolvers,
      tracer: otelSettings === undefined ? undefined : trace.getTracer("eve"),
    };
  };
  const preparePreamble = (
    input: Parameters<ExecutionInstrumentation["preparePreamble"]>[0],
    sessionContext: ReturnType<typeof readSessionContext>,
  ) => {
    return prepareTurnTraceContext({
      ...input,
      ctx: sessionContext.context,
      instrumentation: runtime,
      principals: sessionContext.principals,
      session: {
        agentName: boundSession.agentName,
        channelAudience: sessionContext.conversation.audience,
        channelKind: sessionContext.conversation.channel.kind,
        channelType: sessionContext.instrumentation?.channelType,
        parentLineage: sessionContext.parentLineage,
        parentTraceContext: sessionContext.parentTraceContext,
        rootSessionId: sessionContext.rootSessionId,
        traceSessionId: sessionContext.traceSessionId,
        scheduleId: sessionContext.scheduleId,
        sessionId: boundSession.sessionId,
        title: sessionContext.title,
        traceSeed: sessionContext.traceSeed,
      },
    });
  };
  const memory: MemoryInstrumentation | undefined =
    runtime.memoryOperations === true
      ? createMemoryInstrumentation({
          resolveContext: () => {
            const sessionContext = readSessionContext();
            return {
              hooks: bindHooks(sessionContext),
              rootSessionId: sessionContext.rootSessionId,
              traceSessionId: sessionContext.traceSessionId,
            };
          },
          runInContext: boundRunInContext,
          sessionId: boundSession.sessionId,
        })
      : undefined;
  const prepareExecution = (): SessionInstrumentation => {
    const executionRuntime = captureExecutionRuntime();
    return {
      installAiSdkWarningLogger: ensureAiSdkWarningLogger,
      runStep: async (input, execute) => {
        const policyContext = readSessionContext();
        const hooks = bindHooks(policyContext);
        const settings = executionRuntime.otelSettings;
        if (settings !== undefined && !executionRuntime.ownsAgentSpans) {
          await ensureOtelIntegration();
        }
        const { createAiSdkHookBridge } = await import("#instrumentation/ai-sdk-hook-bridge.js");
        const decision = resolveInstrumentationTraceDecision(
          settings,
          boundSession.agentName,
          policyContext.conversation,
          policyContext.traceSeed,
          readSessionTraceDecision(policyContext.context, boundSession.sessionId),
        );
        const tracer = executionRuntime.tracer;
        const attributes: Record<string, string> = {
          "eve.environment": input.environment,
          "eve.session.id": input.session.sessionId,
          "eve.version": input.eveVersion,
        };
        const functionId = settings?.functionId ?? boundSession.agentName;
        if (functionId) attributes["ai.telemetry.functionId"] = functionId;
        let turnSpan =
          tracer !== undefined &&
          !executionRuntime.ownsAgentSpans &&
          decision?.action !== "drop" &&
          input.hasInput
            ? tracer.startSpan("ai.eve.turn", { attributes })
            : undefined;
        const spanContext = turnSpan?.spanContext();
        const session =
          spanContext === undefined
            ? input.session
            : ({
                ...input.session,
                state: {
                  ...input.session.state,
                  [TURN_TRACE_STATE_KEY]: {
                    spanId: spanContext.spanId,
                    traceFlags: spanContext.traceFlags,
                    traceId: spanContext.traceId,
                  },
                },
              } as typeof input.session);
        let parentContext =
          turnSpan === undefined ? undefined : trace.setSpan(otelContext.active(), turnSpan);
        if (parentContext === undefined && tracer !== undefined) {
          const stored = input.session.state?.[TURN_TRACE_STATE_KEY] as
            | { readonly spanId: string; readonly traceFlags: number; readonly traceId: string }
            | undefined;
          if (stored !== undefined) {
            parentContext = trace.setSpan(
              otelContext.active(),
              trace.wrapSpanContext({ ...stored, isRemote: true }),
            );
          }
        }

        const sessionContext = readSessionContext();
        const runtimeContextSnapshot = snapshotInstrumentationRuntimeContext(
          sessionContext.context,
        );
        const conversation = sessionContext.conversation;
        const audience = conversation.audience;
        const defaultContent = resolveDefaultContentCapture(sessionContext);
        const effectiveDecision =
          decision === undefined
            ? decision
            : applyLiveDeliveryAudienceCeiling(
                decision,
                audience,
                sessionContext.forwardedTracePolicy,
                conversation.environment,
              );
        const capturesRuntimeContextInput =
          effectiveDecision === undefined
            ? defaultContent.recordInputs
            : effectiveDecision.action === "record" && effectiveDecision.recordInputs;
        const dropsTrace = decision?.action === "drop";
        const content = {
          recordInputs:
            !dropsTrace &&
            (effectiveDecision?.action === "record"
              ? effectiveDecision.recordInputs
              : defaultContent.recordInputs),
          recordOutputs:
            !dropsTrace &&
            (effectiveDecision?.action === "record"
              ? effectiveDecision.recordOutputs
              : defaultContent.recordOutputs),
        };
        const suppressGatewayTranscripts = shouldSuppressGatewayTranscripts(content);
        const telemetry = (telemetryInput: {
          readonly bridgeIntegration?: Telemetry;
          readonly runtimeContext?: Readonly<Record<string, unknown>>;
        }): TelemetryOptions | undefined => {
          if (settings === undefined && telemetryInput.bridgeIntegration === undefined) {
            return fallbackTelemetryForContentCapture(content);
          }
          const includeRuntimeContext: Record<string, true> = {};
          for (const key of Object.keys(telemetryInput.runtimeContext ?? {})) {
            includeRuntimeContext[key] = true;
          }
          const sanitizeEveOtelErrors =
            settings !== undefined && !(content.recordInputs && content.recordOutputs);
          const integrations = () =>
            getRegisteredTelemetryIntegrations({
              ...(executionRuntime.ownsAgentSpans
                ? { excludeEveOtelIntegration: true }
                : undefined),
              sanitizeEveOtelErrors,
            });
          return {
            functionId: settings?.functionId ?? boundSession.agentName,
            includeRuntimeContext,
            integrations:
              telemetryInput.bridgeIntegration === undefined
                ? sanitizeEveOtelErrors
                  ? [...integrations()]
                  : undefined
                : [telemetryInput.bridgeIntegration, ...integrations()],
            isEnabled: true,
            recordInputs: content.recordInputs,
            recordOutputs: content.recordOutputs,
          };
        };
        const attemptSession = {
          channelAudience: audience,
          functionId: settings?.functionId ?? boundSession.agentName,
          rootSessionId: sessionContext.rootSessionId,
          sessionId: boundSession.sessionId,
          traceSessionId: sessionContext.traceSessionId,
        };
        const run = () =>
          execute({
            gatewayTraceContextHeaders: createGatewayTraceContextHeaders,
            suppressGatewayTranscripts,
            createHandleEvent: (eventInput) =>
              createInstrumentationHandleEvent({
                ...eventInput,
                ...attemptSession,
                ctx: sessionContext.context,
                deliveryInput,
                agentName: boundSession.agentName,
                channelKind: conversation.channel.kind,
                environment: conversation.environment,
                hooks,
                parentLineage: sessionContext.parentLineage,
                parentTraceContext: sessionContext.parentTraceContext,
                scheduleId: sessionContext.scheduleId,
                title: sessionContext.title,
              }),
            prepareAttempt: (attemptInput) => {
              const scope = attemptScopeOf(attemptSession, attemptInput);
              const callStarts = new Map<string, UnfilteredModelCallStart>();
              const callEnds = new Map<string, UnfilteredModelCallEnd>();
              const bridgeIntegration = createAiSdkHookBridge(
                scope,
                hooks,
                boundRunInContext,
                attemptInput.runtimeContext,
                attemptInput.isFrameworkTool,
                {
                  callStart: (callId) => {
                    const start = callStarts.get(callId);
                    callStarts.delete(callId);
                    return start;
                  },
                  callEnd: (callId) => {
                    const end = callEnds.get(callId);
                    callEnds.delete(callId);
                    return end;
                  },
                },
              );
              return {
                onLanguageModelCallStart: (event) => {
                  if (hooks.capturesInputs ?? hooks.capturesContent) {
                    callStarts.set(event.callId, {
                      instructions: event.instructions,
                      messages: event.messages,
                      tools: event.tools,
                    });
                  }
                },
                onLanguageModelCallEnd: (event) => {
                  const capturesOutputs = hooks.capturesOutputs ?? hooks.capturesContent;
                  if (capturesOutputs || event.providerMetadata !== undefined) {
                    callEnds.set(event.callId, {
                      ...(capturesOutputs ? { content: event.content } : undefined),
                      providerMetadata: event.providerMetadata,
                    });
                  }
                },
                telemetry: telemetry({
                  bridgeIntegration,
                  runtimeContext: attemptInput.runtimeContext,
                }),
              };
            },
            preparePreamble: (preambleInput) => preparePreamble(preambleInput, sessionContext),
            recordError: (error) => {
              if (turnSpan !== undefined) recordErrorOnSpan(turnSpan, error);
            },
            resolveRuntimeContext: (runtimeContextInput) => {
              return buildTelemetryRuntimeContext({
                ...runtimeContextInput,
                capturesContent: capturesRuntimeContextInput,
                context: runtimeContextSnapshot,
                providerResolvers: executionRuntime.runtimeContextResolvers,
              });
            },
            session,
            setTurnId: (turnId) => turnSpan?.setAttribute("eve.turn.id", turnId),
            traceContext:
              spanContext === undefined || !isValidSpanContext(spanContext)
                ? undefined
                : {
                    spanId: spanContext.spanId,
                    traceFlags: spanContext.traceFlags,
                    traceId: spanContext.traceId,
                  },
          });
        try {
          return await otelContext.with(
            withCapture(parentContext ?? otelContext.active(), {
              emit: true,
              recordInputs: content.recordInputs,
              recordOutputs: content.recordOutputs,
            }),
            run,
          );
        } finally {
          turnSpan?.end();
          turnSpan = undefined;
        }
      },
    };
  };
  return {
    prepareDelivery: (delivery) => {
      deliveryInput = delivery;
    },
    createHandleEvent: (input) => {
      const sessionContext = readSessionContext();
      return createInstrumentationHandleEvent({
        agentName: boundSession.agentName,
        channelAudience: sessionContext.conversation.audience,
        channelKind: sessionContext.conversation.channel.kind,
        ctx: sessionContext.context,
        environment: sessionContext.conversation.environment,
        functionId: captureExecutionRuntime().otelSettings?.functionId ?? boundSession.agentName,
        handleEvent: input.handleEvent,
        deliveryInput,
        hooks: bindHooks(sessionContext),
        relayed: input.relayed,
        rootSessionId: sessionContext.rootSessionId,
        traceSessionId: sessionContext.traceSessionId,
        parentLineage: sessionContext.parentLineage,
        parentTraceContext: sessionContext.parentTraceContext,
        scheduleId: sessionContext.scheduleId,
        sessionId: boundSession.sessionId,
        title: sessionContext.title,
      });
    },
    flush: runtime.forceFlush,
    memory,
    prepareExecution,
    preparePreamble: (input) => preparePreamble(input, readSessionContext()),
  };
}

function createDefaultContentSessionInstrumentation(ctx: ContextContainer): SessionInstrumentation {
  return {
    installAiSdkWarningLogger: () => {},
    runStep: async (input, execute) => {
      const sessionContext = readInstrumentationSessionContext(ctx);
      const defaultContent = resolveDefaultContentCapture(sessionContext);
      const suppressGatewayTranscripts = shouldSuppressGatewayTranscripts(defaultContent);
      const telemetry = fallbackTelemetryForContentCapture(defaultContent);
      return execute({
        suppressGatewayTranscripts,
        createHandleEvent: ({ handleEvent }) => handleEvent,
        prepareAttempt: () => ({
          onLanguageModelCallStart: () => {},
          onLanguageModelCallEnd: () => {},
          telemetry,
        }),
        preparePreamble: () => Promise.resolve(undefined),
        recordError: () => {},
        resolveRuntimeContext: () => undefined,
        session: input.session,
        setTurnId: () => {},
      });
    },
  };
}

export function bindSessionInstrumentation(input: {
  readonly agentName: string;
  readonly ctx: ContextContainer;
  readonly rootSessionId: string;
  readonly sessionId: string;
}): ExecutionInstrumentation | undefined {
  const session: BoundInstrumentationSession = {
    agentName: input.agentName,
    rootSessionId: input.rootSessionId,
    traceSessionId: resolveTraceRootSessionId(input.ctx, input.sessionId),
    sessionId: input.sessionId,
  };
  const bound = bindInstrumentationRuntime(getInstrumentationRuntime(), input.ctx, session);
  if (bound !== undefined) return bound;
  return {
    createHandleEvent: ({ handleEvent }) => handleEvent,
    flush: () => Promise.resolve(),
    memory: undefined,
    prepareDelivery: () => {},
    prepareExecution: () => createDefaultContentSessionInstrumentation(input.ctx),
    preparePreamble: () => Promise.resolve(undefined),
  };
}

function isValidSpanContext(spanContext: {
  readonly spanId: string;
  readonly traceId: string;
}): boolean {
  return (
    /^[0-9a-f]{32}$/u.test(spanContext.traceId) &&
    spanContext.traceId !== "00000000000000000000000000000000" &&
    /^[0-9a-f]{16}$/u.test(spanContext.spanId) &&
    spanContext.spanId !== "0000000000000000"
  );
}
