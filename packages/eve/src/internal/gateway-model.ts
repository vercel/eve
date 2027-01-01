import { gateway, type LanguageModel, type LanguageModelMiddleware, wrapLanguageModel } from "ai";

import type { GatewayModelPort } from "#context/core-host.js";
import type { ModelProfile } from "#execution/model-port/prompt-cache.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import { appendPackageUserAgent } from "#internal/user-agent.js";
import { readEnv } from "#shared/node-runtime.js";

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

export function withGatewayTraceContext(
  model: LanguageModel,
  profile: ModelProfile,
  createTraceContextHeaders?: () => Record<string, string> | undefined,
): LanguageModel {
  if (!profile.gateway || createTraceContextHeaders === undefined) return model;
  const provider = globalThis.AI_SDK_DEFAULT_PROVIDER ?? gateway;
  if (typeof model === "string" && typeof provider.languageModel !== "function") return model;
  const gatewayModel = typeof model === "string" ? provider.languageModel(model) : model;
  if (gatewayModel.provider.split(".")[0] !== "gateway") return model;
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

export const eveGatewayModelPort: GatewayModelPort = {
  attributionHeaders: buildGatewayAttributionHeaders,
  withTraceContext: withGatewayTraceContext,
};
