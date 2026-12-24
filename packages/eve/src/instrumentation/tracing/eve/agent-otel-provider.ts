import type { ContextReader } from "#context/key.js";
import { traceStepIndex } from "#instrumentation/scope.js";
import { attemptIdempotencyKey } from "#instrumentation/idempotency.js";
import { ROOT_CONTEXT, context, trace } from "@opentelemetry/api";

import {
  bindTraceStateStore,
  type AgentTraceStateStore,
} from "#instrumentation/tracing/eve/agent-trace-state.js";
import { createAgentApprovalInstrumentation } from "#instrumentation/tracing/eve/agent-approval-instrumentation.js";
import { createAgentChannelDeliveryInstrumentation } from "#instrumentation/tracing/eve/agent-channel-delivery-instrumentation.js";
import { createAgentToolInstrumentation } from "#instrumentation/tracing/eve/agent-tool-instrumentation.js";
import { eveActivationMetadata } from "#instrumentation/tracing/eve/metadata.js";
import { createAgentMemoryInstrumentation } from "#instrumentation/tracing/eve/agent-memory-instrumentation.js";
import { createEveSessionTracing } from "#instrumentation/tracing/eve/session.js";
import type { TraceCapturePolicy } from "#instrumentation/tracing/eve/otel-declaration.js";
import { registerCoreHost } from "#context/core-host.js";
import { eveLoggingTelemetrySink } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";
import { isSampledTrace } from "#shared/trace-policy.js";

registerCoreHost({ telemetry: eveLoggingTelemetrySink });
import { createEveCapturePolicy } from "#instrumentation/tracing/eve/policy.js";
import { withChannelAudience } from "#instrumentation/tracing/eve/channel-audience-context.js";
import type {
  InstrumentationScope,
  InstrumentationHandlerContext,
  InstrumentationModelStartedEvent,
  InstrumentationModelTerminalEvent,
  InstrumentationContextRunner,
  InstrumentationModelCallTerminalEvent,
  InstrumentationModelCallStartedEvent,
  InstrumentationProviderDefinition,
  InstrumentationSessionStartedEvent,
  InstrumentationTraceSeed,
  InstrumentationSessionEndedEvent,
  InstrumentationTraceContext,
  InstrumentationTurnStartedEvent,
} from "#instrumentation/lifecycle.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import type { ConversationEnvironment } from "#context/conversation-context.js";
import { createEveTracing } from "#instrumentation/tracing/eve/operation-input.js";
import {
  gatewayCostAttributes,
  gatewayRoutingAttributes,
  readGatewayCostData,
} from "#instrumentation/tracing/eve/gateway.js";
import type {
  AgentRun,
  AgentSpanIdGenerator,
  AgentTelemetry,
  AttemptOperation,
  ModelOperation,
} from "@vercel/agent-runs";
import { isUserMessageKind } from "#harness/messages.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import { isObject } from "#shared/guards.js";

export interface AgentOtelInstrumentationInput {
  readonly telemetry: AgentTelemetry;
  readonly idGenerator: AgentSpanIdGenerator;
  readonly environment?: ConversationEnvironment;
  readonly recordInputs?: boolean;
  readonly recordOutputs?: boolean;
  readonly frameworkVersion: string;
  readonly stateStore: AgentTraceStateStore;
  readonly tracePolicy?: TraceCapturePolicy;
}

interface AgentOtelInstrumentation {
  readonly hook: InstrumentationProviderDefinition;
  readonly prepareSessionTrace: (
    event: InstrumentationSessionStartedEvent,
    ctx?: ContextReader,
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace: (
    event: InstrumentationTurnStartedEvent,
    ctx?: ContextReader,
  ) => Promise<InstrumentationTraceSeed>;
  readonly readTurnTraceContext: (
    sessionId: string,
    turnId: string,
    ctx?: ContextReader,
  ) => Promise<InstrumentationTraceContext | undefined>;
  readonly decision: AgentRun["decision"];
  readonly runInContext: InstrumentationContextRunner;
}

const MAX_TRACKED_STEPS = 1024;
const MAX_MODEL_SPANS_PER_STEP = 64;

interface TrackedStepEntry {
  readonly sessionId: string;
  readonly turnId: string | undefined;
  readonly attempt: AttemptOperation;
}

interface TrackedModelSpansEntry {
  readonly sessionId: string;
  readonly turnId: string | undefined;
  readonly spans: Map<string, ModelOperation>;
}

export function createAgentOtelInstrumentation(
  input: AgentOtelInstrumentationInput,
): AgentOtelInstrumentation {
  const environment = input.environment ?? resolveInstrumentationEnvironment();
  const recordInputs = input.recordInputs ?? false;
  const recordOutputs = input.recordOutputs ?? false;
  const tracing = createEveTracing(input);
  const capturePolicy = createEveCapturePolicy({
    stateStore: input.stateStore,
    environment,
    recordInputs,
    recordOutputs,
  });
  const steps = new Map<string, TrackedStepEntry>();
  const modelSpans = new Map<string, TrackedModelSpansEntry>();
  const sessionTracing = createEveSessionTracing({ ...input, environment, tracing, capturePolicy });
  const { prepareSessionTrace, prepareTurnTrace } = sessionTracing;

  async function completeOrphanedModelSpans(
    spans: ReadonlyMap<string, ModelOperation>,
  ): Promise<void> {
    for (const operation of spans.values()) {
      if (!operation.finished) {
        await operation.complete({
          outcome: "completed",
          result: { finishReason: "unknown", usage: {} },
        });
      }
    }
  }

  async function evictStepKey(key: string): Promise<void> {
    const trackedModels = modelSpans.get(key);
    if (trackedModels !== undefined) {
      modelSpans.delete(key);
      await completeOrphanedModelSpans(trackedModels.spans);
    }
    const trackedStep = steps.get(key);
    if (trackedStep !== undefined) {
      steps.delete(key);
      if (!trackedStep.attempt.finished) {
        await trackedStep.attempt.complete();
      }
    }
  }

  async function trackStep(scope: InstrumentationScope, attempt: AttemptOperation): Promise<void> {
    const key = attemptIdempotencyKey(scope);
    steps.delete(key);
    while (steps.size >= MAX_TRACKED_STEPS) {
      const oldest = steps.keys().next().value;
      if (oldest === undefined) break;
      await evictStepKey(oldest);
    }
    steps.set(key, { sessionId: scope.sessionId, turnId: scope.turnId, attempt });
  }

  async function trackModelSpan(
    scope: InstrumentationScope,
    idempotencyKey: string,
    operation: ModelOperation,
  ): Promise<void> {
    const key = attemptIdempotencyKey(scope);
    let entry = modelSpans.get(key);
    if (entry === undefined) {
      while (modelSpans.size >= MAX_TRACKED_STEPS) {
        const oldest = modelSpans.keys().next().value;
        if (oldest === undefined) break;
        await evictStepKey(oldest);
      }
      entry = { sessionId: scope.sessionId, turnId: scope.turnId, spans: new Map() };
      modelSpans.set(key, entry);
    }
    entry.spans.delete(idempotencyKey);
    while (entry.spans.size >= MAX_MODEL_SPANS_PER_STEP) {
      const oldestSpanKey = entry.spans.keys().next().value;
      if (oldestSpanKey === undefined) break;
      const oldestSpan = entry.spans.get(oldestSpanKey);
      entry.spans.delete(oldestSpanKey);
      if (oldestSpan !== undefined && !oldestSpan.finished) {
        await oldestSpan.complete({
          outcome: "completed",
          result: { finishReason: "unknown", usage: {} },
        });
      }
    }
    entry.spans.set(idempotencyKey, operation);
  }

  async function sweepTracked(
    predicate: (entry: {
      readonly sessionId: string;
      readonly turnId: string | undefined;
    }) => boolean,
  ): Promise<void> {
    const keys = new Set<string>();
    for (const [key, entry] of modelSpans) {
      if (predicate(entry)) keys.add(key);
    }
    for (const [key, entry] of steps) {
      if (predicate(entry)) keys.add(key);
    }
    for (const key of keys) {
      await evictStepKey(key);
    }
  }

  async function attemptFor(scope: InstrumentationScope, ctx?: ContextReader) {
    const known = steps.get(attemptIdempotencyKey(scope))?.attempt;
    if (known !== undefined) return known;
    const stepIndex = traceStepIndex(scope);
    if (scope.turnId === undefined || stepIndex === undefined) return undefined;
    const turn = await sessionTracing.turnFor(
      scope.sessionId,
      scope.turnId,
      withChannelAudience(ROOT_CONTEXT, scope.channelAudience),
      ctx,
    );
    const index = { stepIndex, attempt: scope.attempt };
    return turn?.findAttempt(index) ?? (turn?.finished === false ? turn.attempt(index) : undefined);
  }

  const tools = createAgentToolInstrumentation({
    tracing,
    attemptFor,
    stepFor: (scope) => steps.get(attemptIdempotencyKey(scope))?.attempt,
    recordInputs,
    recordOutputs,
    stateStore: input.stateStore,
  });
  const approvals = createAgentApprovalInstrumentation({
    tracing,
    actionStateFor: tools.stateFor,
    turnFor: (sessionId, turnId, ctx) => sessionTracing.turnFor(sessionId, turnId, undefined, ctx),
  });
  const memory = createAgentMemoryInstrumentation({
    tracing,
    environment,
    recordInputs,
    recordOutputs,
    stateStore: input.stateStore,
  });

  function turnState(scope: { sessionId: string; turnId: string }, ctx?: ContextReader) {
    return bindTraceStateStore(input.stateStore, ctx).get(
      "turn",
      JSON.stringify([scope.sessionId, scope.turnId]),
    );
  }

  const ctxOf = (handlerCtx?: InstrumentationHandlerContext) =>
    handlerCtx?.snapshot?.stateContext ?? handlerCtx?.snapshot?.context;

  const onSessionStarted = async (
    event: InstrumentationSessionStartedEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> => {
    await prepareSessionTrace(event, ctxOf(handlerCtx));
  };

  const onTurnStarted = async (
    event: InstrumentationTurnStartedEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> => {
    await prepareTurnTrace(event, ctxOf(handlerCtx));
  };

  const onStepStarted = async (
    event: InstrumentationModelStartedEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> => {
    const stepIndex = traceStepIndex(event.scope);
    if (event.scope.turnId === undefined || stepIndex === undefined) return;
    const ctx = ctxOf(handlerCtx);
    const turn = await turnState(
      { sessionId: event.scope.sessionId, turnId: event.scope.turnId },
      ctx,
    );
    if (turn === undefined || !isSampledTrace(turn.context)) return;
    const session = await bindTraceStateStore(input.stateStore, ctx).get(
      "session",
      event.scope.sessionId,
    );
    const operation = await sessionTracing.turnFor(
      event.scope.sessionId,
      event.scope.turnId,
      withChannelAudience(ROOT_CONTEXT, event.scope.channelAudience),
      ctx,
    );
    if (operation === undefined || operation.finished) return;
    const activeSpanContext = trace.getSpan(context.active())?.spanContext();
    const attempt = await operation.attempt({
      stepIndex,
      attempt: event.scope.attempt,
      runtimeContext: event.runtimeContext,
      channel: eveActivationMetadata({ session, turn, sessionId: event.scope.sessionId }).channel,
      links:
        activeSpanContext === undefined || activeSpanContext.traceId === turn.context.traceId
          ? undefined
          : [{ relationship: "execution.delivery", context: activeSpanContext }],
    });
    if (operation.finished) {
      await attempt.complete();
      return;
    }
    await trackStep(event.scope, attempt);
  };

  const onStepTerminal = async (
    event: InstrumentationModelTerminalEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> => {
    const ctx = ctxOf(handlerCtx);
    const key = attemptIdempotencyKey(event.scope);
    const failure = attemptFailed(event)
      ? {
          outcome: "failed" as const,
          error: event.error,
          errorType:
            event.errorCode ?? (event.error instanceof Error ? event.error.name : undefined),
        }
      : undefined;
    for (const operation of modelSpans.get(key)?.spans.values() ?? []) {
      await operation.complete(
        failure ?? { outcome: "completed", result: { finishReason: "unknown", usage: {} } },
      );
    }
    modelSpans.delete(key);
    await tools.drain(key, failure, ctx);
    const attempt = steps.get(key)?.attempt ?? (await attemptFor(event.scope, ctx));
    steps.delete(key);
    await attempt?.complete(failure);
    if (failure !== undefined) await tools.forgetAttempt(event.scope, ctx);
  };

  const onSessionEnded = async (
    event: InstrumentationSessionEndedEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> => {
    const ctx = ctxOf(handlerCtx);
    await sweepTracked((entry) => entry.sessionId === event.sessionId);
    await sessionTracing.sessionEnded(event, ctx);
    await tools.deleteForSession(event.sessionId, ctx);
    await bindTraceStateStore(input.stateStore, ctx).delete("session", event.sessionId);
  };

  async function openTurnOf(scope: InstrumentationScope, ctx?: ContextReader) {
    if (scope.turnId === undefined || traceStepIndex(scope) !== undefined) return undefined;
    const turn = await turnState({ sessionId: scope.sessionId, turnId: scope.turnId }, ctx);
    if (turn === undefined || !isSampledTrace(turn.context)) return undefined;
    const operation = await sessionTracing.turnFor(
      scope.sessionId,
      scope.turnId,
      withChannelAudience(ROOT_CONTEXT, scope.channelAudience),
      ctx,
    );
    return operation?.finished === false ? operation : undefined;
  }

  const onModelCallStarted = async (
    event: InstrumentationModelCallStartedEvent,
    handlerCtx?: InstrumentationHandlerContext,
  ): Promise<void> => {
    const parent =
      steps.get(attemptIdempotencyKey(event.scope))?.attempt ??
      (await openTurnOf(event.scope, ctxOf(handlerCtx)));
    if (parent === undefined) return;
    const operation = await parent.modelCall(
      {
        provider: event.model.provider,
        modelId: event.model.modelId,
        messages: recordInputs
          ? event.input?.messages.map((message) =>
              isObject(message) && message.role === "user"
                ? { ...message, kind: isUserMessageKind(message.kind) ? message.kind : undefined }
                : message,
            )
          : undefined,
        instructions: recordInputs ? event.input?.instructions : undefined,
        tools: recordInputs ? event.input?.tools : undefined,
        runtimeContext: event.runtimeContext,
      },
      event.idempotencyKey,
    );
    await trackModelSpan(event.scope, event.idempotencyKey, operation);
  };

  const onModelCallTerminal = async (
    event: InstrumentationModelCallTerminalEvent,
  ): Promise<void> => {
    const attemptKey = attemptIdempotencyKey(event.scope);
    const models = modelSpans.get(attemptKey)?.spans;
    const operation = models?.get(event.idempotencyKey);
    models?.delete(event.idempotencyKey);
    if (models !== undefined && models.size === 0) modelSpans.delete(attemptKey);
    const target = steps.get(attemptKey)?.attempt ?? operation;
    if (event.outcome === "completed" && target !== undefined) {
      const cost = readGatewayCostData(event.providerMetadata);
      if (cost !== undefined) target.attributes(gatewayCostAttributes(cost));
      if (cost?.generationId !== undefined && operation !== undefined && operation !== target)
        operation.attributes({ "gen_ai.generation.id": cost.generationId });
      const routing = gatewayRoutingAttributes(event.providerMetadata);
      if (routing !== undefined) target.attributes(routing);
      if (
        operation !== undefined &&
        event.providerToolCalls !== undefined &&
        event.providerToolCalls.length > 0
      ) {
        const names = [...new Set(event.providerToolCalls.map((call) => call.toolName))];
        operation.attributes({
          "eve.provider_tool_calls.count": event.providerToolCalls.length,
          "eve.provider_tool_calls.names": names,
        });
      }
    }
    if (operation === undefined) return;
    if (event.outcome === "completed")
      await operation.complete({
        outcome: "completed",
        result: { ...event, content: recordOutputs ? event.content : undefined },
      });
    else if (isTurnCancellation(event.error)) await operation.complete({ outcome: "cancelled" });
    else if (event.error === undefined && event.errorType !== undefined)
      await operation.complete({ outcome: "failed", errorType: event.errorType });
    else await operation.fail(event.error);
  };

  const channelDeliveries = createAgentChannelDeliveryInstrumentation({
    recordInputs,
    stateStore: input.stateStore,
  });

  return {
    hook: {
      events: {
        ...channelDeliveries,
        ...approvals,
        "model.settled": onStepTerminal,

        "model.retried": onStepTerminal,
        "model.started": onStepStarted,
        "model.call.settled": onModelCallTerminal,

        "model.call.started": onModelCallStarted,
        "session.ended": onSessionEnded,
        "session.started": onSessionStarted,
        ...tools.events,
        "turn.settled": async (event, handlerCtx) => {
          await sweepTracked(
            (entry) => entry.sessionId === event.sessionId && entry.turnId === event.turnId,
          );
          await sessionTracing.turnSettled(event, ctxOf(handlerCtx));
        },
        "turn.started": onTurnStarted,
      },
      name: "eve.otel",
      projectEvent: capturePolicy.projectEvent,
      receivesTurnScopes: true,
      tracePolicy: () => ({ emit: true, recordInputs, recordOutputs }),
    },
    prepareSessionTrace,
    prepareTurnTrace,
    readTurnTraceContext: sessionTracing.readTurnTraceContext,
    decision: tracing.decision,
    async runInContext(operation, execute, ctx) {
      if (operation.type === "memory.operation")
        return memory.runInContext(operation, execute, ctx);
      const ceiling = { emit: true, ...(await capturePolicy.forOperation(operation.scope, ctx)) };
      const inTurn = async () => {
        if (operation.scope.turnId === undefined) return execute();
        const turn = await sessionTracing.turnFor(
          operation.scope.sessionId,
          operation.scope.turnId,
          withChannelAudience(ROOT_CONTEXT, operation.scope.channelAudience),
          ctx,
        );
        if (turn !== undefined && !turn.finished) return turn.run(execute, ceiling);
        const { sessionId, turnId } = operation.scope;
        return input.telemetry.suppressed !== undefined &&
          (await sessionTracing.dropped(sessionId, turnId, ctx))
          ? input.telemetry.suppressed(execute)
          : execute();
      };
      if (operation.type === "tool.call")
        return tools.runInContext(operation, execute, ceiling, inTurn, ctx);
      const model = modelSpans
        .get(attemptIdempotencyKey(operation.scope))
        ?.spans.get(operation.idempotencyKey);
      return model !== undefined && !model.finished ? model.run(execute, ceiling) : inTurn();
    },
  };
}

function attemptFailed(event: InstrumentationModelTerminalEvent): boolean {
  return (
    event.type === "model.retried" ||
    (event.outcome !== "completed" && event.outcome !== "cancelled")
  );
}
