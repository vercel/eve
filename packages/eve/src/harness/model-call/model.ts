import type {
  LanguageModelV4Middleware,
  LanguageModelV4StreamPart,
  ProviderV4,
} from "@ai-sdk/provider";
import { gateway, type LanguageModel, type LanguageModelMiddleware, wrapLanguageModel } from "ai";

import { DisabledProviderToolsKey, ModelMaxOutputTokensKey } from "#context/keys.js";
import type { KernelConfig } from "#harness/types.js";
import type { ModelChoice } from "#definitions/model.js";
import type { RuntimeModel } from "#runtime/agent/resolve-model.js";
import { evaluateStepModel, stepModel, type ValueRun } from "#definitions/step.js";
import type { Step } from "#harness/step/context.js";
import type { ModelProfile } from "#harness/model-profile.js";
import { appendPackageUserAgent } from "#internal/user-agent.js";
import { extractMaxOutputTokensRejection } from "#harness/model-call/errors.js";

export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
const MIN_MAX_OUTPUT_TOKENS = 4_096;
const OUTPUT_WINDOW_HEADROOM_TOKENS = 4_096;

function providerModel(model: LanguageModel): Exclude<LanguageModel, string> | undefined {
  if (typeof model !== "string") return model;
  const provider =
    (Reflect.get(globalThis, "AI_SDK_DEFAULT_PROVIDER") as ProviderV4 | undefined) ?? gateway;
  return typeof provider.languageModel === "function" ? provider.languageModel(model) : undefined;
}

export function rememberDisabledProviderTools(
  step: Step,
  modelId: string,
  names: readonly string[],
): void {
  const cached = step.ctx.get(DisabledProviderToolsKey) ?? {};
  const merged = [...new Set([...(cached[modelId] ?? []), ...names])];
  step.ctx.set(DisabledProviderToolsKey, { ...cached, [modelId]: merged });
}

export function rememberModelMaxOutputTokens(
  step: Step,
  modelId: string,
  value: number | null,
): void {
  const cached = step.ctx.get(ModelMaxOutputTokensKey) ?? {};
  step.ctx.set(ModelMaxOutputTokensKey, { ...cached, [modelId]: value });
}

export function resolveMaxOutputTokens(
  contextWindowTokens: number | undefined,
  estimatedInputTokens: number,
  override: number | null | undefined,
  defaultTarget = DEFAULT_MAX_OUTPUT_TOKENS,
): number | undefined {
  if (override === null) return undefined;
  const target = override === undefined ? defaultTarget : Math.min(override, defaultTarget);
  if (contextWindowTokens === undefined || contextWindowTokens <= 0) {
    return target;
  }
  const windowCap = Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(contextWindowTokens / 4));
  const available = contextWindowTokens - estimatedInputTokens;
  if (available <= 0) {
    return Math.max(1, Math.min(target, MIN_MAX_OUTPUT_TOKENS, contextWindowTokens));
  }
  const preferred = available - OUTPUT_WINDOW_HEADROOM_TOKENS;
  const headroomCap =
    preferred >= MIN_MAX_OUTPUT_TOKENS ? preferred : Math.min(MIN_MAX_OUTPUT_TOKENS, available);
  return Math.max(1, Math.min(target, windowCap, headroomCap, contextWindowTokens));
}

export function nextMaxOutputTokensOverride(
  error: unknown,
  currentOverride: number | null | undefined,
  attemptedMaxOutputTokens: number | undefined,
): { readonly next: number | null; readonly maxAllowed?: number } | undefined {
  if (currentOverride === null) return undefined;
  const rejection = extractMaxOutputTokensRejection(error);
  if (rejection === undefined) return undefined;
  const { maxAllowed } = rejection;
  const belowAttempt =
    attemptedMaxOutputTokens === undefined ||
    (maxAllowed !== undefined && maxAllowed < attemptedMaxOutputTokens);
  return {
    next:
      maxAllowed !== undefined && maxAllowed !== currentOverride && belowAttempt
        ? maxAllowed
        : null,
    ...(maxAllowed !== undefined && { maxAllowed }),
  };
}

export function buildGatewayAttributionHeaders(
  profile: ModelProfile,
  runtimeIdentity: KernelConfig["runtimeIdentity"],
): Record<string, string> | undefined {
  if (!profile.gateway) return undefined;

  const title = runtimeIdentity?.agentName ?? runtimeIdentity?.agentId;
  const deploymentHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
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
  const gatewayModel = providerModel(model);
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

export function withUniqueCallIds(model: LanguageModel, taken: Iterable<string>): LanguageModel {
  const resolved = providerModel(model) ?? gateway.languageModel(String(model));
  return wrapLanguageModel({ model: resolved, middleware: uniqueCallIds(new Set(taken)) });
}

function uniqueCallIds(taken: Set<string>): LanguageModelV4Middleware {
  return {
    specificationVersion: "v4",
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream();
      return { ...rest, stream: stream.pipeThrough(renameRepeatedCalls(taken)) };
    },
  };
}

function renameRepeatedCalls(
  taken: Set<string>,
): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
  const renamed = new Map<string, string>();
  const streaming = new Set<string>();
  const introduce = (id: string): string => {
    let next = id;
    for (let n = 2; taken.has(next); n++) next = `${id}_${n}`;
    taken.add(next);
    if (next === id) renamed.delete(id);
    else renamed.set(id, next);
    return next;
  };
  const current = (id: string) => renamed.get(id) ?? id;
  return new TransformStream({
    transform(part, controller) {
      switch (part.type) {
        case "tool-input-start":
          streaming.add(part.id);
          controller.enqueue({ ...part, id: introduce(part.id) });
          return;
        case "tool-input-delta":
        case "tool-input-end":
          controller.enqueue({ ...part, id: current(part.id) });
          return;
        case "tool-call": {
          const id = streaming.delete(part.toolCallId)
            ? current(part.toolCallId)
            : introduce(part.toolCallId);
          controller.enqueue({ ...part, toolCallId: id });
          return;
        }
        case "tool-result":
        case "tool-approval-request":
          controller.enqueue({ ...part, toolCallId: current(part.toolCallId) });
          return;
        default:
          controller.enqueue(part);
      }
    },
  });
}

export async function resolveEffectiveRuntimeModel(
  step: Step,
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
