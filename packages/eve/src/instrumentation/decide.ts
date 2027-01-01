import {
  DEFAULT_DECISION_MODEL,
  decideWithMetadata,
  resolveDecisionModel,
} from "#ai/decision-adapter.js";
import type { DecisionPurpose } from "#ai/decide.js";
import type { DecisionModel, DecisionOptions, DecisionQuestion } from "#ai/decision-types.js";
import { mergeGatewayTranscriptSuppression } from "#execution/model-port/provider-safety.js";
import { decisionResults } from "#instrumentation/decision-results.js";
import { Experimental_DecisionRefusalError as DecisionRefusalError } from "@ai-sdk/provider";
import { context } from "@opentelemetry/api";
import { currentCapture, type DecisionOperation } from "@vercel/agent-runs";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AgentIdentityKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { getRegisteredTelemetryIntegrations } from "#instrumentation/ai-sdk-telemetry.js";
import type { InstrumentationDecisionCall } from "#instrumentation/lifecycle.js";
import type { InstrumentationRuntime } from "#instrumentation/runtime.js";
import { getInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import { readInstrumentationSessionContext } from "#instrumentation/session-context.js";
import {
  fallbackTelemetryForContentCapture,
  resolveDefaultContentCapture,
  resolveInstrumentationTraceDecision,
} from "#instrumentation/content-policy.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import {
  applyLiveDeliveryAudienceCeiling,
  shouldSuppressGatewayTranscripts,
} from "#shared/trace-policy.js";
import { readSessionTraceDecision } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { withChannelAudience } from "#instrumentation/tracing/eve/channel-audience-context.js";
import { withOperationTraceContext } from "#instrumentation/tracing/eve/conversation-context.js";
import {
  gatewayCostAttributes,
  readGatewayCostData,
} from "#instrumentation/tracing/eve/gateway.js";
import { eveTurnIdentity } from "#instrumentation/tracing/eve/operation-input.js";
import { resolveTraceRootSessionId } from "#context/trace-root.js";
import type { JsonObject } from "#shared/json.js";

function isGatewayDecisionModel(model: DecisionModel): boolean {
  if (typeof model === "string") return true;
  return (
    typeof model.provider === "string" && model.provider.toLowerCase().split(".")[0] === "gateway"
  );
}

function applyDecisionGatewayTranscripts<
  const Questions extends Readonly<Record<string, DecisionQuestion>>,
>(
  options: DecisionOptions<Questions>,
  model: DecisionModel,
  suppress: boolean,
): DecisionOptions<Questions> {
  if (!suppress || !isGatewayDecisionModel(model)) {
    return { ...options, model };
  }
  const providerOptions = mergeGatewayTranscriptSuppression(
    options.providerOptions,
    true,
  ) as Record<string, JsonObject>;
  return { ...options, model, providerOptions };
}

export async function decideWithTracing<
  const Questions extends Readonly<Record<string, DecisionQuestion>>,
>(options: DecisionOptions<Questions>, purpose: DecisionPurpose) {
  const runtime = getInstrumentationRuntime();
  const store = contextStorage.getStore();
  const ctx = store ?? new ContextContainer();
  const session = readInstrumentationSessionContext(ctx);
  const model = resolveDecisionModel(options.model ?? DEFAULT_DECISION_MODEL);
  if (runtime === undefined) {
    const defaultCapture = resolveDefaultContentCapture(session, currentCapture());
    const suppress = shouldSuppressGatewayTranscripts(defaultCapture);
    const telemetry = fallbackTelemetryForContentCapture(defaultCapture);
    return decideWithMetadata(
      applyDecisionGatewayTranscripts(options, model, suppress),
      telemetry === undefined ? undefined : { telemetry },
    );
  }
  const agentName = ctx.get(AgentIdentityKey)?.name ?? ctx.get(SessionAgentKey)?.name ?? "eve";
  const sessionId = ctx.get(SessionIdKey);
  const call: InstrumentationDecisionCall = {
    idempotencyKey: `decision:${crypto.randomUUID()}`,
    purpose,
    model:
      typeof model === "string"
        ? { modelId: model }
        : { modelId: model.modelId, provider: model.provider },
    sessionId,
    turnId: ctx.get(SessionKey)?.turn.id,
    rootSessionId: session.parent?.rootSessionId ?? sessionId,
    traceSessionId: sessionId === undefined ? undefined : resolveTraceRootSessionId(ctx, sessionId),
  };
  const hooks =
    runtime.hooks.hasHandlers?.("decision.started", "decision.settled") === false
      ? undefined
      : (runtime.hooks.forTrace?.(
          { agentName, ...session.conversation },
          { ceiling: session.forwardedTracePolicy?.ceiling, ctx },
        ) ?? runtime.hooks);
  const run = async () => {
    await hooks?.publish({
      ...call,
      type: "decision.started",
      input: { state: options.state, questions: options.questions },
    });
    let operation: DecisionOperation | undefined;
    try {
      const trace = await startDecisionSpan(runtime, session, agentName, call);
      operation = trace?.operation;
      const telemetry = trace?.telemetry ?? resolveDefaultContentCapture(session, currentCapture());
      const request = applyDecisionGatewayTranscripts(
        options,
        model,
        shouldSuppressGatewayTranscripts(telemetry),
      );
      const execute = () => decideWithMetadata(request, { telemetry });
      if (!hooks && !operation) return execute();
      const result = await (operation === undefined ? execute() : operation.run(execute));
      const cost = readGatewayCostData(result.providerMetadata);
      const usage = {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      };
      const output = { answers: result.answers };
      operation?.attributes({
        "gen_ai.response.id": result.response.id,
        "gen_ai.response.model": result.response.modelId,
        ...gatewayCostAttributes(cost ?? {}),
      });
      await operation?.complete({ output: decisionResults(options.questions, output), usage });
      await hooks?.publish({
        ...call,
        type: "decision.settled",
        outcome: "completed",
        output,
        usage: {
          ...usage,
          ...(cost?.cost !== undefined && { costUsd: cost.cost }),
          ...(cost?.marketCost !== undefined && { marketCostUsd: cost.marketCost }),
        },
        responseId: result.response.id,
        responseModelId: result.response.modelId,
      });
      return result;
    } catch (error) {
      if (DecisionRefusalError.isInstance(error)) {
        const output = { refused: error.questionIds };
        await operation?.complete({ output: decisionResults(options.questions, output) });
        await hooks?.publish({ ...call, type: "decision.settled", outcome: "refused", output });
      } else {
        await operation?.complete({ failed: true, errorCode: "decision_error" });
        await hooks?.publish({
          ...call,
          type: "decision.settled",
          outcome: "failed",
          errorCode: "decision_error",
        });
      }
      throw error;
    }
  };
  return hooks !== undefined && store === undefined ? contextStorage.run(ctx, run) : run();
}

async function startDecisionSpan(
  runtime: InstrumentationRuntime,
  session: ReturnType<typeof readInstrumentationSessionContext>,
  agentName: string,
  call: InstrumentationDecisionCall,
) {
  const settings = runtime.otelSettings;
  const traceDecision = runtime.decision;
  if (settings === undefined || traceDecision === undefined) return undefined;
  const { sessionId, turnId } = call;
  const turnContext =
    sessionId === undefined || turnId === undefined
      ? undefined
      : await runtime.readTurnTraceContext?.(sessionId, turnId, session.context);
  const decision = resolveInstrumentationTraceDecision(
    settings,
    agentName,
    session.conversation,
    session.traceSeed,
    sessionId === undefined ? undefined : readSessionTraceDecision(session.context, sessionId),
  );
  const effective =
    decision === undefined
      ? undefined
      : applyLiveDeliveryAudienceCeiling(
          decision,
          session.audience,
          session.forwardedTracePolicy,
          session.conversation.environment,
        );
  const inherited = currentCapture();
  const record = effective?.action === "record";
  const emit = record && inherited?.emit !== false;
  const capture = {
    emit,
    recordInputs: emit && effective.recordInputs && inherited?.recordInputs !== false,
    recordOutputs: emit && effective.recordOutputs && inherited?.recordOutputs !== false,
  };
  let host = withChannelAudience(context.active(), session.audience);
  if (sessionId !== undefined)
    host = withOperationTraceContext(host, {
      sessionId,
      rootSessionId: session.parent?.rootSessionId,
      traceSessionId: call.traceSessionId,
    });
  const operation = await traceDecision({
    ...call.model,
    purpose: call.purpose,
    identity:
      sessionId === undefined || turnId === undefined
        ? undefined
        : eveTurnIdentity({ sessionId, rootSessionId: session.parent?.rootSessionId, turnId }),
    agentName: settings.functionId ?? agentName,
    capture,
    parent: turnContext ?? session.traceSeed,
    context: host,
  });
  const telemetry = {
    integrations: [...getRegisteredTelemetryIntegrations({ excludeEveOtelIntegration: true })],
    recordInputs: capture.recordInputs && operation.capture.emit && operation.capture.recordInputs,
    recordOutputs:
      capture.recordOutputs && operation.capture.emit && operation.capture.recordOutputs,
  };
  return { operation, telemetry };
}
