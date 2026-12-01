import type { DecisionPurpose } from "#ai/decide.js";
import {
  DEFAULT_DECISION_MODEL,
  decideWithMetadata,
  resolveDecisionModel,
} from "#ai/decision-adapter.js";
import type { DecisionOptions, DecisionQuestion } from "#ai/decision-types.js";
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
import {
  readInstrumentationSessionContext,
  resolveInstrumentationTraceDecision,
} from "#instrumentation/session-context.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import {
  applyLiveDeliveryAudienceCeiling,
  defaultContentCapture,
} from "#shared/forwarded-trace-policy.js";
import { resolveTraceRootSessionId } from "#shared/trace-root.js";
import { readSessionTraceDecision } from "#tracing/eve/agent-trace-context-store.js";
import { withChannelAudience } from "#tracing/eve/channel-audience-context.js";
import { withOperationTraceContext } from "#tracing/eve/conversation-context.js";
import { gatewayCostAttributes, readGatewayCostData } from "#tracing/eve/gateway.js";
import { eveTurnIdentity } from "#tracing/eve/session.js";

export type DecisionResultRecord =
  | { question_index: number; question_name: string; type: "predicate"; probability: number }
  | {
      question_index: number;
      question_name: string;
      type: "choice";
      value: string;
      probability?: number;
    }
  | {
      question_index: number;
      question_name: string;
      type: "score";
      value: number;
      levels: string[];
    }
  | { question_index: number; question_name: string; type: "refusal" };

export function decisionResults(
  questions: Readonly<Record<string, DecisionQuestion>>,
  outcome:
    | { readonly answers: Readonly<Record<string, unknown>> }
    | { readonly refused: readonly string[] },
): DecisionResultRecord[] {
  return Object.entries(questions).flatMap(([name, q], index): DecisionResultRecord[] => {
    const base = { question_index: index, question_name: name };
    if ("refused" in outcome)
      return outcome.refused.includes(name) ? [{ ...base, type: "refusal" }] : [];
    const ans = outcome.answers[name] as Record<string, unknown> | undefined;
    if (ans?.type === "refusal") return [{ ...base, type: "refusal" }];
    if (ans?.type !== q.type) return [];
    if (q.type === "boolean" && typeof ans.probability === "number")
      return [{ ...base, type: "predicate", probability: ans.probability }];
    if (q.type === "choice" && typeof ans.choice === "string") {
      const prob = (ans.probabilities as Record<string, unknown> | undefined)?.[ans.choice];
      return [
        {
          ...base,
          type: "choice",
          value: ans.choice,
          ...(typeof prob === "number" && { probability: prob }),
        },
      ];
    }
    if (
      q.type === "score" &&
      typeof ans.score === "number" &&
      q.criteria.length >= 2 &&
      q.criteria.every((l) => typeof l === "string")
    )
      return [{ ...base, type: "score", value: ans.score, levels: [...q.criteria] }];
    return [];
  });
}

export async function decideWithTracing<
  const Questions extends Readonly<Record<string, DecisionQuestion>>,
>(options: DecisionOptions<Questions>, purpose: DecisionPurpose) {
  const runtime = getInstrumentationRuntime();
  if (runtime === undefined) return decideWithMetadata(options);
  const ctx = contextStorage.getStore() ?? new ContextContainer();
  const session = readInstrumentationSessionContext(ctx);
  const agentName = ctx.get(SessionAgentKey)?.name ?? "eve";
  const ceiling = session.forwardedTracePolicy?.ceiling;
  const hooks =
    runtime.hooks.forTrace?.({ agentName, ...session.conversation }, { ceiling }) ?? runtime.hooks;
  const { otelSettings: settings, decision: traceDecision } = runtime;
  if (settings === undefined || traceDecision === undefined)
    return decideWithMetadata(options, {
      telemetry: aiSdkCapture(defaultContentCapture(session.conversation, ceiling), hooks),
    });

  const sessionId = ctx.get(SessionIdKey);
  const turnId = ctx.get(SessionKey)?.turn.id;
  const turnContext =
    sessionId !== undefined && turnId !== undefined
      ? await runtime.readTurnTraceContext?.(sessionId, turnId)
      : undefined;
  const decision = resolveInstrumentationTraceDecision(
    settings,
    agentName,
    session.conversation,
    session.traceSeed,
    sessionId === undefined ? undefined : readSessionTraceDecision(ctx, sessionId),
  );
  const effective =
    decision &&
    applyLiveDeliveryAudienceCeiling(
      decision,
      session.audience,
      session.forwardedTracePolicy,
      session.conversation.environment,
    );
  const inherited = currentCapture();
  const record = effective?.action === "record";
  let host = withChannelAudience(context.active(), session.audience);
  if (sessionId !== undefined)
    host = withOperationTraceContext(host, {
      sessionId,
      rootSessionId: session.parent?.rootSessionId,
      traceSessionId: resolveTraceRootSessionId(ctx, sessionId),
    });
  const model = resolveDecisionModel(options.model ?? DEFAULT_DECISION_MODEL);
  const operation = await traceDecision({
    modelId: typeof model === "string" ? model : model.modelId,
    provider: typeof model === "string" ? undefined : model.provider,
    purpose,
    identity:
      sessionId !== undefined && turnId !== undefined
        ? eveTurnIdentity({ sessionId, rootSessionId: session.parent?.rootSessionId, turnId })
        : undefined,
    agentName: settings.functionId ?? agentName,
    capture: {
      emit: record && inherited?.emit !== false,
      recordInputs: record && effective.recordInputs && inherited?.recordInputs !== false,
      recordOutputs: record && effective.recordOutputs && inherited?.recordOutputs !== false,
    },
    parent: turnContext ?? session.traceSeed,
    context: host,
  });
  const telemetry = {
    integrations: [...getRegisteredTelemetryIntegrations({ excludeEveOtelIntegration: true })],
    ...aiSdkCapture(operation.capture, hooks),
  };
  try {
    const result = await operation.run(() =>
      decideWithMetadata({ ...options, model }, { telemetry }),
    );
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
