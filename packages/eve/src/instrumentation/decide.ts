import {
  DEFAULT_DECISION_MODEL,
  decideWithMetadata,
  resolveDecisionModel,
} from "#ai/decision-adapter.js";
import type { DecisionPurpose } from "#ai/decide.js";
import type { DecisionModel, DecisionOptions, DecisionQuestion } from "#ai/decision-types.js";
import { mergeGatewayTranscriptSuppression } from "#execution/model-port/provider-safety.js";
import { decisionResults } from "#instrumentation/decision-results.js";
import { Experimental_DecisionRefusalError as DecisionRefusalError } from "#compiled/@ai-sdk/provider/index.js";
import { context } from "#compiled/@opentelemetry/api/index.js";
import { currentCapture } from "#compiled/@vercel/agent-runs/index.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import {
  aiSdkCapture,
  getRegisteredTelemetryIntegrations,
} from "#instrumentation/ai-sdk-telemetry.js";
import { getInstrumentationRuntime } from "#instrumentation/runtime-global.js";
import { readInstrumentationSessionContext } from "#instrumentation/session-context.js";
import {
  fallbackTelemetryForContentCapture,
  resolveDefaultContentCapture,
  resolveInstrumentationTraceDecision,
} from "#instrumentation/content-policy.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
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
  const ctx = contextStorage.getStore() ?? new ContextContainer();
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
  const agentName = ctx.get(SessionAgentKey)?.name ?? "eve";
  const ceiling = session.forwardedTracePolicy?.ceiling;
  const hooks =
    runtime.hooks.forTrace?.({ agentName, ...session.conversation }, { ceiling }) ?? runtime.hooks;
  const settings = runtime.otelSettings;
  const traceDecision = runtime.decision;
  if (settings === undefined || traceDecision === undefined) {
    const defaultCapture = resolveDefaultContentCapture(session, currentCapture());
    const suppress = shouldSuppressGatewayTranscripts(defaultCapture);
    return decideWithMetadata(applyDecisionGatewayTranscripts(options, model, suppress), {
      telemetry: aiSdkCapture(defaultCapture, hooks),
    });
  }
  const sessionId = ctx.get(SessionIdKey);
  const turnId = ctx.get(SessionKey)?.turn.id;
  const turnContext =
    sessionId === undefined || turnId === undefined
      ? undefined
      : await runtime.readTurnTraceContext?.(sessionId, turnId);
  const decision = resolveInstrumentationTraceDecision(
    settings,
    agentName,
    session.conversation,
    session.traceSeed,
    sessionId === undefined ? undefined : readSessionTraceDecision(ctx, sessionId),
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
  const capture = {
    emit: record && inherited?.emit !== false,
    recordInputs: record && effective.recordInputs && inherited?.recordInputs !== false,
    recordOutputs: record && effective.recordOutputs && inherited?.recordOutputs !== false,
  };
  let host = withChannelAudience(context.active(), session.audience);
  if (sessionId !== undefined)
    host = withOperationTraceContext(host, {
      sessionId,
      rootSessionId: session.parent?.rootSessionId,
      traceSessionId: resolveTraceRootSessionId(ctx, sessionId),
    });
  const operation = await traceDecision({
    modelId: typeof model === "string" ? model : model.modelId,
    provider: typeof model === "string" ? undefined : model.provider,
    purpose,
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
    ...aiSdkCapture(operation.capture, hooks),
  };
  const suppress =
    !capture.emit ||
    !operation.capture.emit ||
    shouldSuppressGatewayTranscripts(capture) ||
    shouldSuppressGatewayTranscripts(operation.capture);
  const requestOptions = applyDecisionGatewayTranscripts(options, model, suppress);
  try {
    const result = await operation.run(() => decideWithMetadata(requestOptions, { telemetry }));
    operation.attributes({
      "gen_ai.response.id": result.response.id,
      "gen_ai.response.model": result.response.modelId,
      ...gatewayCostAttributes(readGatewayCostData(result.providerMetadata) ?? {}),
    });
    await operation.complete({
      output: decisionResults(options.questions, { answers: result.answers }),
      usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens },
    });
    return result;
  } catch (error) {
    await operation.complete(
      DecisionRefusalError.isInstance(error)
        ? { output: decisionResults(options.questions, { refused: error.questionIds }) }
        : { failed: true, errorCode: "decision_error" },
    );
    throw error;
  }
}
