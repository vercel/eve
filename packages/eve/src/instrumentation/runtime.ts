import type { DeliverHookPayload } from "#channel/types.js";
import type { Telemetry, TelemetryOptions } from "ai";
import { context as otelContext, trace } from "#compiled/@opentelemetry/api/index.js";

import type {
  InstrumentationScope,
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
  type BuildTelemetryRuntimeContextInput,
} from "#instrumentation/runtime-context.js";
import {
  aiSdkCapture,
  getRegisteredTelemetryIntegrations,
  hasRegisteredEveOtelIntegration,
} from "#instrumentation/ai-sdk-telemetry-registry.js";
import type { createAiSdkHookBridge as CreateAiSdkHookBridge } from "#instrumentation/ai-sdk-hook-bridge.js";
import {
  attemptScopeOf,
  createInstrumentationHandleEvent,
  type AttemptPlace,
  type CreateInstrumentationHandleEventInput,
} from "#instrumentation/native-events.js";
import type { HandleEventFn } from "#harness/types.js";
import { recordErrorOnSpan } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";
import {
  prepareTurnTraceContext,
  type PrepareTurnTraceContextInput,
} from "#instrumentation/prepare-trace-context.js";
import type { TraceContext } from "#protocol/session-events/families/session.js";
import type {
  OtelHarnessSettings,
  RuntimeContextResolver,
} from "#instrumentation/tracing/eve/otel-declaration.js";
import type { AgentSpanIdGenerator } from "#compiled/@vercel/agent-runs/index.js";
import { contextStorage, type ContextContainer } from "#context/container.js";
import {
  createMemoryInstrumentation,
  type MemoryInstrumentation,
} from "#instrumentation/memory.js";
import { ConversationIdKey, ParentSessionKey } from "#context/keys.js";
import { withCapture } from "#compiled/@vercel/agent-runs/otel.js";
import type { AgentRun } from "#compiled/@vercel/agent-runs/index.js";
import type { SamplingOperation as AgentSamplingOperation } from "#instrumentation/tracing/eve/otel-registration.js";
import { readInstrumentationSessionContext } from "#instrumentation/session-context.js";
import { readSessionTraceDecision } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { resolveInstrumentationTraceDecision } from "#instrumentation/content-policy.js";
import { applyLiveDeliveryAudienceCeiling, defaultContentCapture } from "#shared/trace-policy.js";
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

let cachedCreateAiSdkHookBridge: typeof CreateAiSdkHookBridge | undefined;

async function loadCreateAiSdkHookBridge(): Promise<typeof CreateAiSdkHookBridge> {
  if (cachedCreateAiSdkHookBridge !== undefined) return cachedCreateAiSdkHookBridge;
  const mod = await import("#instrumentation/ai-sdk-hook-bridge.js");
  cachedCreateAiSdkHookBridge = mod.createAiSdkHookBridge;
  return cachedCreateAiSdkHookBridge;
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
    event: InstrumentationSessionStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace?: (
    event: InstrumentationTurnStartedEvent,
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
    const sessionContext = readInstrumentationSessionContext(contextStorage.getStore() ?? ctx);
    return {
      ...sessionContext,
      rootSessionId: sessionContext.parent?.rootSessionId ?? boundSession.rootSessionId,
      traceSessionId,
    };
  };
  const bindHooks = (sessionContext: ReturnType<typeof readSessionContext>) => {
    return (
      baseHooks.forTrace?.(
        { agentName: boundSession.agentName, ...sessionContext.conversation },
        { ceiling: sessionContext.forwardedTracePolicy?.ceiling },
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
          runInContext: runtime.runInContext,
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
        if (
          settings !== undefined &&
          !executionRuntime.ownsAgentSpans &&
          !hasRegisteredEveOtelIntegration()
        ) {
          const { ensureOtelIntegration } = await import("#instrumentation/ai-sdk-telemetry.js");
          ensureOtelIntegration();
        }
        const createAiSdkHookBridge = await loadCreateAiSdkHookBridge();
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
        const defaultContent = defaultContentCapture(
          conversation,
          sessionContext.forwardedTracePolicy?.ceiling,
        );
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
        const aiSdkContent =
          settings !== undefined && !executionRuntime.ownsAgentSpans
            ? content
            : aiSdkCapture(content, hooks);
        const telemetry = (telemetryInput: {
          readonly bridgeIntegration?: Telemetry;
          readonly runtimeContext?: Readonly<Record<string, unknown>>;
        }): TelemetryOptions | undefined => {
          if (settings === undefined && telemetryInput.bridgeIntegration === undefined) {
            return undefined;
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
            recordInputs: aiSdkContent.recordInputs,
            recordOutputs: aiSdkContent.recordOutputs,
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
            createHandleEvent: (eventInput) =>
              createInstrumentationHandleEvent({
                ...eventInput,
                ...attemptSession,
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
                  if (event.providerMetadata !== undefined) {
                    providerMetadata.set(event.callId, event.providerMetadata);
                  }
                },
                scope,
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
            telemetry: () => telemetry({}),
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
  return bindInstrumentationRuntime(getInstrumentationRuntime(), input.ctx, session);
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
