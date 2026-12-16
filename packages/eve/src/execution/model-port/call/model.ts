import { type LanguageModel, type LanguageModelMiddleware, wrapLanguageModel } from "ai";

import type { KernelConfig } from "#harness/types.js";
import {
  evaluateStepModel,
  stepModel,
  type ModelChoice,
  type StepSource,
  type ValueRun,
} from "#definitions/harness/stack.js";
import type { RuntimeModel } from "#internal/runtime-model.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import { readEnv, requireNodePackage } from "#shared/node-runtime.js";
import { appendPackageUserAgent } from "#internal/user-agent.js";

export function buildGatewayAttributionHeaders(
  profile: ModelProfile,
  runtimeIdentity: KernelConfig["runtimeIdentity"],
): Record<string, string> | undefined {
  if (!profile.gateway) return undefined;

  const title = runtimeIdentity?.agentName ?? runtimeIdentity?.agentId;
  const deploymentHost = readEnv("VERCEL_PROJECT_PRODUCTION_URL") || readEnv("VERCEL_URL");
  const referer = deploymentHost ? `https://${deploymentHost}` : undefined;

  const headers: Record<string, string> = Object.fromEntries(appendPackageUserAgent(new Headers()));
  if (title) headers["x-title"] = title;
  if (referer) headers["http-referer"] = referer;
  return headers;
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

let cachedGatewayProvider: DefaultGatewayProvider | undefined;

function loadDefaultGatewayProvider(): DefaultGatewayProvider | undefined {
  if (cachedGatewayProvider !== undefined) return cachedGatewayProvider;
  try {
    cachedGatewayProvider = requireNodePackage<{ readonly gateway?: DefaultGatewayProvider }>(
      "ai",
      import.meta.url,
    )?.gateway;
  } catch {
    return undefined;
  }
  return cachedGatewayProvider;
}

export function resolveDefaultLanguageModel(
  modelId: string,
): Exclude<LanguageModel, string> | undefined {
  const provider =
    (Reflect.get(globalThis, "AI_SDK_DEFAULT_PROVIDER") as DefaultGatewayProvider | undefined) ??
    loadDefaultGatewayProvider();
  return typeof provider?.languageModel === "function"
    ? provider.languageModel(modelId)
    : undefined;
}

export function withGatewayTraceContext(
  model: LanguageModel,
  profile: ModelProfile,
  createTraceContextHeaders?: () => Record<string, string> | undefined,
): LanguageModel {
  if (!profile.gateway || createTraceContextHeaders === undefined) return model;
  const gatewayModel = typeof model === "string" ? resolveDefaultLanguageModel(model) : model;
  if (gatewayModel === undefined || gatewayModel.provider.split(".")[0] !== "gateway") return model;
  const middleware: LanguageModelMiddleware = {
    async transformParams({ params }) {
      const traceHeaders = createTraceContextHeaders();
      return traceHeaders === undefined
        ? params
        : { ...params, headers: { ...params.headers, ...traceHeaders } };
    },
  };
  return wrapLanguageModel({ model: gatewayModel, middleware });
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
