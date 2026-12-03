import type { LanguageModel, ModelMessage } from "ai";

import {
  openaiNativeCompaction,
  openaiUnreadableWarning,
  supportsOpenAICompaction,
  withoutOpenAICompaction,
} from "#harness/compaction/openai.js";
import type {
  AgentPromptCacheDefinition,
  AnthropicPromptCacheTtl,
} from "#shared/agent-definition.js";
import type { NativeCompaction } from "#shared/compaction-strategy.js";
import type { JsonObject } from "#shared/json.js";

type ProviderOptions = Record<string, JsonObject> | undefined;

export interface NativeCompactionProfile extends NativeCompaction {
  readonly isTrigger: (
    providerOptions: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
  ) => boolean;
  readonly prepare: (request: {
    readonly gateway: boolean;
    readonly messages: readonly ModelMessage[];
    readonly providerOptions: ProviderOptions;
  }) => { readonly messages: ModelMessage[]; readonly providerOptions: ProviderOptions };
}

export interface ModelProfile {
  readonly gateway: boolean;
  readonly provider: string;
  readonly anthropicCache: { readonly ttl: AnthropicPromptCacheTtl } | undefined;
  readonly filesOutsideToolResults: boolean;
  readonly googleSearchDropsTools: boolean;
  readonly nativeCompaction: NativeCompactionProfile | undefined;
  readonly appendCompactionCheckpoint: boolean;
}

export function modelIdentity(model: LanguageModel): {
  readonly provider: string;
  readonly modelId: string;
} {
  return typeof model === "string"
    ? { provider: "gateway", modelId: model }
    : { provider: model.provider, modelId: model.modelId };
}

export function resolveModelProfile(
  model: LanguageModel,
  promptCache?: AgentPromptCacheDefinition,
): ModelProfile {
  const provider = typeof model === "string" ? "gateway" : lowerCaseOrEmpty(model.provider);
  const modelId = typeof model === "string" ? model : lowerCaseOrEmpty(model.modelId);
  const topLevelProvider = provider.split(".")[0]!;
  if (topLevelProvider === "gateway") {
    const vendor = modelId.split("/")[0]!;
    const oneHour = vendor === "anthropic" && promptCache?.anthropic?.ttl === "1h";
    return {
      appendCompactionCheckpoint: appendCompactionCheckpointFor({ modelId, provider }),
      anthropicCache: oneHour ? { ttl: "1h" } : undefined,
      filesOutsideToolResults: false,
      gateway: true,
      googleSearchDropsTools: PRE_GEMINI_3_MODEL.test(modelId),
      nativeCompaction: nativeCompactionFor({ modelId, provider }),
      provider: vendor,
    };
  }
  const anthropic =
    promptCache?.anthropic !== undefined ||
    provider.includes("anthropic") ||
    (provider.includes("bedrock") && modelId.includes("anthropic"));
  return {
    appendCompactionCheckpoint: appendCompactionCheckpointFor({ modelId, provider }),
    anthropicCache: anthropic ? { ttl: promptCache?.anthropic?.ttl ?? "5m" } : undefined,
    filesOutsideToolResults: provider.endsWith(".chat") || provider.includes("openai-compatible"),
    gateway: false,
    googleSearchDropsTools: PRE_GEMINI_3_MODEL.test(modelId),
    nativeCompaction: nativeCompactionFor({ modelId, provider }),
    provider: topLevelProvider,
  };
}

export function prepareNativeCompactionRequest(
  profile: ModelProfile,
  request: {
    readonly messages: readonly ModelMessage[];
    readonly providerOptions: ProviderOptions;
  },
): { readonly messages: ModelMessage[]; readonly providerOptions: ProviderOptions } {
  if (profile.nativeCompaction === undefined) {
    return {
      messages: withoutOpenAICompaction(request.messages),
      providerOptions: request.providerOptions,
    };
  }
  return profile.nativeCompaction.prepare({ ...request, gateway: profile.gateway });
}

export function unreadableCompactionWarning(
  profile: ModelProfile,
  messages: readonly ModelMessage[],
  model: { readonly provider: string; readonly modelId: string },
): string | undefined {
  return profile.nativeCompaction === undefined
    ? openaiUnreadableWarning(messages, model)
    : undefined;
}

export function nativeCompactionFor(model: {
  readonly provider: string;
  readonly modelId: string;
}): NativeCompactionProfile | undefined {
  return supportsOpenAICompaction(model) ? openaiNativeCompaction : undefined;
}

// OpenAI Responses drops the reasoning of kept messages when anything before them changes or they
// are rewritten, so a text checkpoint goes after them and they stay unedited.
export function appendCompactionCheckpointFor(model: {
  readonly provider: string;
  readonly modelId: string;
}): boolean {
  return supportsOpenAICompaction(model);
}

const PRE_GEMINI_3_MODEL =
  /(^|\/)gemini-(?:[12](?:[.-]|$)|pro(?:-vision)?$|robotics-er-1\.5(?:[.-]|$))/i;

function lowerCaseOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}
