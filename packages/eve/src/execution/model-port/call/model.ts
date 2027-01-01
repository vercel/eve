import { gateway as defaultGateway, type LanguageModel } from "ai";

import type { GatewayModelPort } from "#context/core-host.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import {
  evaluateStepModel,
  stepModel,
  type ModelChoice,
  type StepSource,
  type ValueRun,
} from "#definitions/harness/stack.js";
import type { RuntimeModel } from "#internal/runtime-model.js";
import type { ModelProfile } from "#execution/model-port/prompt-cache.js";

export function buildGatewayAttributionHeaders(
  profile: ModelProfile,
  runtimeIdentity: KernelConfig["runtimeIdentity"],
  gateway?: GatewayModelPort,
): Record<string, string> | undefined {
  return gateway?.attributionHeaders?.(profile, runtimeIdentity);
}

const MAX_GATEWAY_TAG_LENGTH = 64;

export function gatewayAgentTag(
  enabled: boolean | undefined,
  headers: Record<string, string> | undefined,
): string | undefined {
  const title = headers?.["x-title"];
  if (enabled !== true || !title) return undefined;
  const tag = `agent:${title}`;
  if (tag.length <= MAX_GATEWAY_TAG_LENGTH) return tag;
}

type DefaultGatewayProvider = {
  readonly languageModel?: (modelId: string) => Exclude<LanguageModel, string>;
};

export function resolveDefaultLanguageModel(
  model: LanguageModel,
): Exclude<LanguageModel, string> | undefined {
  if (typeof model !== "string") return model;
  const provider =
    (globalThis as { AI_SDK_DEFAULT_PROVIDER?: DefaultGatewayProvider }).AI_SDK_DEFAULT_PROVIDER ??
    defaultGateway;
  return typeof provider.languageModel === "function" ? provider.languageModel(model) : undefined;
}

export function withGatewayTraceContext(
  model: LanguageModel,
  profile: ModelProfile,
  createTraceContextHeaders?: () => Record<string, string> | undefined,
  gateway?: GatewayModelPort,
): LanguageModel {
  return gateway?.withTraceContext?.(model, profile, createTraceContextHeaders) ?? model;
}

export async function resolveEffectiveRuntimeModel(
  step: StepSource & { readonly config: Pick<KernelConfig, "resolveModel"> },
  run?: ValueRun,
): Promise<{
  readonly choice: ModelChoice;
  readonly model: RuntimeModel;
}> {
  const choice = run === undefined ? await stepModel(step) : await evaluateStepModel(step, run);
  if (choice === undefined) {
    throw new Error(
      "The dynamic model returned no model, so there's none to call. Return a model from its render or record.",
    );
  }
  return {
    choice,
    model: choice.model ?? (await step.config.resolveModel(choice.reference)),
  };
}
