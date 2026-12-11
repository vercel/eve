import * as aiSdk from "ai";
import {
  DEFAULT_DECISION_MODEL,
  type DecisionModel,
  type DecisionOptions,
  type DecisionQuestion,
} from "#ai/decision-types.js";
import { ensureAiSdkWarningLogger } from "#instrumentation/ai-sdk-warnings.js";
import { localGatewayDecisionModel } from "#models/auth/transport.js";

export { DEFAULT_DECISION_MODEL };

type AiSdkDecide = typeof aiSdk.experimental_decide;
type AiSdkDecideOptions = Parameters<AiSdkDecide>[0];

export type DecisionInstrumentation = Pick<AiSdkDecideOptions, "telemetry">;

export function resolveDecisionModel(model: DecisionModel): DecisionModel {
  if (typeof model !== "string") return model;
  const local = localGatewayDecisionModel(model);
  if (local !== undefined) return local as DecisionModel;
  const provider =
    Reflect.get(globalThis, "AI_SDK_DEFAULT_PROVIDER") ?? Reflect.get(aiSdk, "gateway");
  const factory: unknown =
    provider == null
      ? undefined
      : (Reflect.get(provider, "decisionModel") ?? Reflect.get(provider, "evaluationModel"));
  if (typeof factory !== "function") return model;
  try {
    return (factory.call(provider, model) as DecisionModel | null | undefined) ?? model;
  } catch {
    return model;
  }
}

function resolveAiSdkDecide(): AiSdkDecide {
  const decideWithAiSdk = Reflect.get(aiSdk, "decide") ?? Reflect.get(aiSdk, "experimental_decide");
  if (typeof decideWithAiSdk !== "function") {
    throw new Error(
      'decide requires an installed "ai" package that exports decide or experimental_decide. Install a version of "ai" supported by eve, such as ai@^7.0.137.',
    );
  }
  return decideWithAiSdk as AiSdkDecide;
}

export function decideWithMetadata<
  const Questions extends Readonly<Record<string, DecisionQuestion>>,
>(
  {
    model = DEFAULT_DECISION_MODEL,
    state,
    questions,
    maxRetries,
    signal,
    providerOptions,
  }: DecisionOptions<Questions>,
  instrumentation?: DecisionInstrumentation,
) {
  const decideWithAiSdk = resolveAiSdkDecide();
  ensureAiSdkWarningLogger();
  if (
    typeof model !== "string" &&
    typeof Reflect.get(model, "doDecide") !== "function" &&
    typeof Reflect.get(model, "doEvaluate") !== "function"
  ) {
    throw new TypeError(
      "decide requires a provider decision model implementation, not just its identity.",
    );
  }
  return decideWithAiSdk({
    model: (typeof model === "string"
      ? (localGatewayDecisionModel(model) ?? model)
      : model) as AiSdkDecideOptions["model"],
    state,
    questions,
    maxRetries,
    abortSignal: signal,
    providerOptions,
    ...instrumentation,
  });
}
