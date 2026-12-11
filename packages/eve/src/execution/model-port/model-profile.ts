import type { LanguageModel, ModelMessage } from "ai";

import {
  anthropicNativeCompaction,
  anthropicUnreadableWarning,
  supportsAnthropicCompaction,
  withoutAnthropicCompaction,
} from "#execution/compaction/anthropic.js";
import {
  openaiNativeCompaction,
  openaiUnreadableWarning,
  supportsOpenAICompaction,
  withoutOpenAICompaction,
} from "#execution/compaction/openai.js";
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
  readonly rejectsAssistantFinalPrompt: boolean;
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
      anthropicCache: oneHour ? { ttl: "1h" } : undefined,
      filesOutsideToolResults: false,
      gateway: true,
      googleSearchDropsTools: PRE_GEMINI_3_MODEL.test(modelId),
      nativeCompaction: nativeCompactionFor({ modelId, provider }),
      provider: vendor,
      rejectsAssistantFinalPrompt: vendor === "anthropic",
    };
  }
  const anthropic =
    promptCache?.anthropic !== undefined ||
    provider.includes("anthropic") ||
    (provider.includes("bedrock") && modelId.includes("anthropic"));
  return {
    anthropicCache: anthropic ? { ttl: promptCache?.anthropic?.ttl ?? "5m" } : undefined,
    filesOutsideToolResults: provider.endsWith(".chat") || provider.includes("openai-compatible"),
    gateway: false,
    googleSearchDropsTools: PRE_GEMINI_3_MODEL.test(modelId),
    nativeCompaction: nativeCompactionFor({ modelId, provider }),
    provider: topLevelProvider,
    rejectsAssistantFinalPrompt: anthropic,
  };
}

interface ForeignCompaction {
  readonly strip: <Message extends ModelMessage>(messages: readonly Message[]) => Message[];
  readonly warn: (
    messages: readonly ModelMessage[],
    model: { readonly provider: string; readonly modelId: string },
  ) => string | undefined;
}

function foreignCompaction(profile: ModelProfile): ForeignCompaction {
  if (profile.nativeCompaction === anthropicNativeCompaction) {
    return { strip: withoutOpenAICompaction, warn: openaiUnreadableWarning };
  }
  if (profile.nativeCompaction === openaiNativeCompaction) {
    return { strip: withoutAnthropicCompaction, warn: anthropicUnreadableWarning };
  }
  return {
    strip: <Message extends ModelMessage>(messages: readonly Message[]) =>
      withoutAnthropicCompaction(withoutOpenAICompaction(messages)),
    warn: (messages, model) =>
      openaiUnreadableWarning(messages, model) ?? anthropicUnreadableWarning(messages, model),
  };
}

export function prepareNativeCompactionRequest(
  profile: ModelProfile,
  request: {
    readonly messages: readonly ModelMessage[];
    readonly providerOptions: ProviderOptions;
  },
): { readonly messages: ModelMessage[]; readonly providerOptions: ProviderOptions } {
  const messages = foreignCompaction(profile).strip(request.messages);
  if (profile.nativeCompaction === undefined)
    return { messages, providerOptions: request.providerOptions };
  return profile.nativeCompaction.prepare({
    gateway: profile.gateway,
    messages,
    providerOptions: request.providerOptions,
  });
}

export function unreadableCompactionWarning(
  profile: ModelProfile,
  messages: readonly ModelMessage[],
  model: { readonly provider: string; readonly modelId: string },
): string | undefined {
  return foreignCompaction(profile).warn(messages, model);
}

export function nativeCompactionFor(model: {
  readonly provider: string;
  readonly modelId: string;
}): NativeCompactionProfile | undefined {
  if (supportsOpenAICompaction(model)) return openaiNativeCompaction;
  return supportsAnthropicCompaction(model) ? anthropicNativeCompaction : undefined;
}

const PRE_GEMINI_3_MODEL =
  /(^|\/)gemini-(?:[12](?:[.-]|$)|pro(?:-vision)?$|robotics-er-1\.5(?:[.-]|$))/i;

function lowerCaseOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}
