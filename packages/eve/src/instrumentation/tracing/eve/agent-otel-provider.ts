import { traceStepIndex } from "#instrumentation/scope.js";
import { attemptIdempotencyKey } from "#instrumentation/lifecycle.js";
import { ROOT_CONTEXT, context, trace } from "#compiled/@opentelemetry/api/index.js";

import type { AgentTraceStateStore } from "#instrumentation/tracing/eve/agent-trace-state.js";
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
} from "#compiled/@vercel/agent-runs/index.js";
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
  ) => Promise<InstrumentationTraceSeed>;
  readonly prepareTurnTrace: (
    event: InstrumentationTurnStartedEvent,
  ) => Promise<InstrumentationTraceSeed>;
  readonly readTurnTraceContext: (
    sessionId: string,
    turnId: string,
  ) => Promise<InstrumentationTraceContext | undefined>;
  readonly decision: AgentRun["decision"];
  readonly runInContext: InstrumentationContextRunner;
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
  const steps = new Map<string, AttemptOperation>();
  const modelSpans = new Map<string, Map<string, ModelOperation>>();
  const sessionTracing = createEveSessionTracing({ ...input, environment, tracing, capturePolicy });
  const { prepareSessionTrace, prepareTurnTrace } = sessionTracing;

  async function attemptFor(scope: InstrumentationScope) {
    const known = steps.get(attemptIdempotencyKey(scope));
    if (known !== undefined) return known;
    const stepIndex = traceStepIndex(scope);
    if (scope.turnId === undefined || stepIndex === undefined) return undefined;
    const turn = await sessionTracing.turnFor(
      scope.sessionId,
      scope.turnId,
      withChannelAudience(ROOT_CONTEXT, scope.channelAudience),
    );
    const index = { stepIndex, attempt: scope.attempt };
    return turn?.findAttempt(index) ?? (turn?.finished === false ? turn.attempt(index) : undefined);
  }

  const tools = createAgentToolInstrumentation({
    tracing,
    attemptFor,
    stepFor: (scope) => steps.get(attemptIdempotencyKey(scope)),
    recordInputs,
    recordOutputs,
    stateStore: input.stateStore,
  });
  const approvals = createAgentApprovalInstrumentation({
    tracing,
    actionStateFor: tools.stateFor,
    turnFor: (sessionId, turnId) => sessionTracing.turnFor(sessionId, turnId),
  });
  const memory = createAgentMemoryInstrumentation({
    tracing,
    environment,
    recordInputs,
    recordOutputs,
    stateStore: input.stateStore,
  });

  function turnState(scope: { sessionId: string; turnId: string }) {
    return input.stateStore.get("turn", JSON.stringify([scope.sessionId, scope.turnId]));
  }

  const onSessionStarted = async (event: InstrumentationSessionStartedEvent): Promise<void> => {
    await prepareSessionTrace(event);
  };

  const onTurnStarted = async (event: InstrumentationTurnStartedEvent): Promise<void> => {
    await prepareTurnTrace(event);
  };

  const onStepStarted = async (event: InstrumentationModelStartedEvent): Promise<void> => {
    const stepIndex = traceStepIndex(event.scope);
    if (event.scope.turnId === undefined || stepIndex === undefined) return;
    const turn = await turnState({ sessionId: event.scope.sessionId, turnId: event.scope.turnId });
    if (turn === undefined || !isSampledTrace(turn.context)) return;
    const session = await input.stateStore.get("session", event.scope.sessionId);
    const operation = await sessionTracing.turnFor(
      event.scope.sessionId,
      event.scope.turnId,
      withChannelAudience(ROOT_CONTEXT, event.scope.channelAudience),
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
    steps.set(attemptIdempotencyKey(event.scope), attempt);
  };

  const onStepTerminal = async (event: InstrumentationModelTerminalEvent): Promise<void> => {
    const key = attemptIdempotencyKey(event.scope);
    const failure = attemptFailed(event)
      ? {
          outcome: "failed" as const,
          error: event.error,
          errorType:
            event.errorCode ?? (event.error instanceof Error ? event.error.name : undefined),
        }
      : undefined;
    for (const operation of modelSpans.get(key)?.values() ?? []) {
      await operation.complete(
        failure ?? { outcome: "completed", result: { finishReason: "unknown", usage: {} } },
      );
    }
    modelSpans.delete(key);
    await tools.drain(key, failure);
    const attempt = steps.get(key) ?? (await attemptFor(event.scope));
    steps.delete(key);
    await attempt?.complete(failure);
    if (failure !== undefined) await tools.forgetAttempt(event.scope);
  };

  const onSessionEnded = async (event: InstrumentationSessionEndedEvent): Promise<void> => {
    await sessionTracing.sessionEnded(event);
    await tools.deleteForSession(event.sessionId);
    await input.stateStore.delete("session", event.sessionId);
  };

  async function openTurnOf(scope: InstrumentationScope) {
    if (scope.turnId === undefined || traceStepIndex(scope) !== undefined) return undefined;
    const turn = await turnState({ sessionId: scope.sessionId, turnId: scope.turnId });
    if (turn === undefined || !isSampledTrace(turn.context)) return undefined;
    const operation = await sessionTracing.turnFor(
      scope.sessionId,
      scope.turnId,
      withChannelAudience(ROOT_CONTEXT, scope.channelAudience),
    );
    return operation?.finished === false ? operation : undefined;
  }

  const onModelCallStarted = async (event: InstrumentationModelCallStartedEvent): Promise<void> => {
    const parent = steps.get(attemptIdempotencyKey(event.scope)) ?? (await openTurnOf(event.scope));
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
    let models = modelSpans.get(attemptIdempotencyKey(event.scope));
    if (models === undefined)
      modelSpans.set(attemptIdempotencyKey(event.scope), (models = new Map()));
    models.set(event.idempotencyKey, operation);
  };

  const onModelCallTerminal = async (
    event: InstrumentationModelCallTerminalEvent,
  ): Promise<void> => {
    const models = modelSpans.get(attemptIdempotencyKey(event.scope));
    const operation = models?.get(event.idempotencyKey);
    models?.delete(event.idempotencyKey);
    const target = steps.get(attemptIdempotencyKey(event.scope)) ?? operation;
    if (event.outcome === "completed" && target !== undefined) {
      const cost = readGatewayCostData(event.providerMetadata);
      if (cost !== undefined) target.attributes(gatewayCostAttributes(cost));
      if (cost?.generationId !== undefined && operation !== undefined && operation !== target)
        operation.attributes({ "gen_ai.generation.id": cost.generationId });
      const routing = gatewayRoutingAttributes(event.providerMetadata);
      if (routing !== undefined) target.attributes(routing);
    }
    if (operation === undefined) return;
    if (event.outcome === "completed")
      await operation.complete({
        outcome: "completed",
        result: { ...event, content: recordOutputs ? event.content : undefined },
      });
    else if (isTurnCancellation(event.error)) await operation.complete({ outcome: "cancelled" });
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
        "turn.settled": sessionTracing.turnSettled,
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
    async runInContext(operation, execute) {
      if (operation.type === "memory.operation") return memory.runInContext(operation, execute);
      const ceiling = { emit: true, ...(await capturePolicy.forOperation(operation.scope)) };
      const inTurn = async () => {
        if (operation.scope.turnId === undefined) return execute();
        const turn = await sessionTracing.turnFor(
          operation.scope.sessionId,
          operation.scope.turnId,
          withChannelAudience(ROOT_CONTEXT, operation.scope.channelAudience),
        );
        if (turn !== undefined && !turn.finished) return turn.run(execute, ceiling);
        const { sessionId, turnId } = operation.scope;
        return input.telemetry.suppressed !== undefined &&
          (await sessionTracing.dropped(sessionId, turnId))
          ? input.telemetry.suppressed(execute)
          : execute();
      };
      if (operation.type === "tool.call")
        return tools.runInContext(operation, execute, ceiling, inTurn);
      const model = modelSpans
        .get(attemptIdempotencyKey(operation.scope))
        ?.get(operation.idempotencyKey);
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
