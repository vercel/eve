import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet } from "ai";

import type { ModelProfile, NativeCompactionProfile } from "#execution/model-port/model-profile.js";
import type { AgentPromptCacheDefinition } from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

const PRE_GEMINI_3_MODEL =
  /(^|\/)gemini-(?:[12](?:[.-]|$)|pro(?:-vision)?$|robotics-er-1\.5(?:[.-]|$))/i;

const lowerCaseOrEmpty = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

export function modelIdentity(model: LanguageModel): {
  readonly provider: string;
  readonly modelId: string;
} {
  return typeof model === "string"
    ? { provider: "gateway", modelId: model }
    : {
        provider: typeof model.provider === "string" ? model.provider : "",
        modelId: typeof model.modelId === "string" ? model.modelId : "",
      };
}

export function resolveBaseModelProfile(
  model: LanguageModel,
  promptCache?: AgentPromptCacheDefinition,
  nativeCompaction?: NativeCompactionProfile,
): ModelProfile {
  const provider = typeof model === "string" ? "gateway" : lowerCaseOrEmpty(model.provider);
  const modelId = typeof model === "string" ? model : lowerCaseOrEmpty(model.modelId);
  const topLevelProvider = provider.split(".")[0]!;
  if (topLevelProvider === "gateway") {
    const vendor = modelId.split("/")[0]!;
    return {
      anthropicCache:
        vendor === "anthropic" && promptCache?.anthropic?.ttl === "1h" ? { ttl: "1h" } : undefined,
      filesOutsideToolResults: false,
      gateway: true,
      googleSearchDropsTools: PRE_GEMINI_3_MODEL.test(modelId),
      nativeCompaction,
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
    nativeCompaction,
    provider: topLevelProvider,
    rejectsAssistantFinalPrompt: anthropic,
  };
}

const ANTHROPIC_CACHE_MARKERS = Object.freeze({
  "5m": Object.freeze({
    anthropic: Object.freeze({ cacheControl: Object.freeze({ type: "ephemeral" }) }),
    bedrock: Object.freeze({ cachePoint: Object.freeze({ type: "default" }) }),
  }),
  "1h": Object.freeze({
    anthropic: Object.freeze({ cacheControl: Object.freeze({ type: "ephemeral", ttl: "1h" }) }),
    bedrock: Object.freeze({ cachePoint: Object.freeze({ type: "default", ttl: "1h" }) }),
  }),
});

type AnthropicCache = NonNullable<ModelProfile["anthropicCache"]>;

export function mergeGatewayAutoCaching(
  base: Readonly<Record<string, unknown>> | undefined,
  provider: string,
): Record<string, unknown> {
  const baseGateway =
    base?.gateway !== undefined && typeof base.gateway === "object" && base.gateway !== null
      ? (base.gateway as Record<string, unknown>)
      : undefined;

  const caching = baseGateway?.caching ?? "auto";
  const mergedGateway: Record<string, unknown> = { ...baseGateway, caching };
  if (caching === "auto" && provider === "anthropic") {
    mergedGateway.cacheAnchorMessageIndex = baseGateway?.cacheAnchorMessageIndex ?? 0;
  }

  return {
    ...base,
    gateway: mergedGateway,
  };
}

export function omitGatewayAutoCaching(
  providerOptions: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const gateway = providerOptions.gateway;
  if (!isObject(gateway)) {
    return { ...providerOptions };
  }
  const { caching, ...rest } = gateway;
  return { ...providerOptions, gateway: caching === "auto" ? rest : gateway };
}

export function effectiveStepProviderOptions(
  profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): Record<string, JsonObject> | undefined {
  return (
    profile.gateway
      ? profile.anthropicCache === undefined
        ? mergeGatewayAutoCaching(providerOptions, profile.provider)
        : providerOptions && omitGatewayAutoCaching(providerOptions)
      : providerOptions
  ) as Record<string, JsonObject> | undefined;
}

const OPENAI_CACHE_OPTION_KEYS: ReadonlySet<string> = new Set([
  "promptCacheKey",
  "promptCacheOptions",
  "promptCacheRetention",
]);
const VERTEX_CACHE_OPTION_KEYS: ReadonlySet<string> = new Set([
  "cacheControl",
  "cache_control",
  "cachedContent",
]);
const PROMPT_CACHE_OPTION_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["anthropic", new Set(["cacheControl", "cache_control"])],
  ["azure", OPENAI_CACHE_OPTION_KEYS],
  ["bedrock", new Set(["cachePoint"])],
  ["gateway", new Set(["cacheAnchorMessageIndex", "cacheTtl", "cache_ttl"])],
  ["google", new Set(["cachedContent"])],
  ["googleVertex", VERTEX_CACHE_OPTION_KEYS],
  ["openai", OPENAI_CACHE_OPTION_KEYS],
  ["vertex", VERTEX_CACHE_OPTION_KEYS],
]);

export function omitPromptCaching(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (providerOptions === undefined) return undefined;

  let changed = false;
  const result: Record<string, unknown> = {};
  for (const [namespace, value] of Object.entries(providerOptions)) {
    const keys = PROMPT_CACHE_OPTION_KEYS.get(namespace);
    if (keys === undefined || !isObject(value)) {
      result[namespace] = value;
      continue;
    }
    const entries = Object.entries(value);
    const kept = entries.filter(
      ([key, entry]) =>
        !keys.has(key) && !(namespace === "gateway" && key === "caching" && entry === "auto"),
    );
    if (kept.length === entries.length) {
      result[namespace] = value;
      continue;
    }
    changed = true;
    if (kept.length > 0) result[namespace] = Object.fromEntries(kept);
  }
  if (!changed) return providerOptions;
  return Object.keys(result).length === 0 ? undefined : result;
}

export function applyLastToolCacheBreakpoint(tools: ToolSet, cache: AnthropicCache): ToolSet {
  const entries = Object.entries(tools);
  if (entries.length === 0) {
    return tools;
  }

  let targetIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const tool = entries[i]?.[1] as Record<string, unknown> | undefined;
    if (tool?.type !== "provider") {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex === -1) {
    return tools;
  }

  const result: Record<string, unknown> = {};
  for (let i = 0; i < entries.length; i++) {
    const [name, tool] = entries[i] as [string, Record<string, unknown>];
    if (i === targetIndex) {
      const existingProviderOptions =
        tool.providerOptions !== undefined && typeof tool.providerOptions === "object"
          ? (tool.providerOptions as Record<string, unknown>)
          : undefined;
      result[name] = {
        ...tool,
        providerOptions: {
          ...existingProviderOptions,
          ...ANTHROPIC_CACHE_MARKERS[cache.ttl],
        },
      };
    } else {
      result[name] = tool;
    }
  }

  return result as ToolSet;
}

export function applySystemCacheBreakpoint(
  instructions: readonly SystemModelMessage[],
  cache: AnthropicCache,
): SystemModelMessage[] {
  if (instructions.length === 0) return [...instructions];

  const result = [...instructions];
  const last = result[result.length - 1]!;
  result[result.length - 1] = {
    ...last,
    providerOptions: {
      ...last.providerOptions,
      ...ANTHROPIC_CACHE_MARKERS[cache.ttl],
    },
  };
  return result;
}

export function applyConversationCacheControl(
  messages: readonly ModelMessage[],
  cache: AnthropicCache,
): ModelMessage[] {
  if (messages.length === 0) {
    return [...messages];
  }

  const out = [...messages];

  const mark = (index: number): void => {
    const message = out[index];
    if (message === undefined) {
      return;
    }
    out[index] = {
      ...message,
      providerOptions: {
        ...message.providerOptions,
        ...ANTHROPIC_CACHE_MARKERS[cache.ttl],
      },
    };
  };

  let lastCacheable = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    const candidate = out[i];
    if (candidate !== undefined && !isNonCacheableAssistantMessage(candidate)) {
      lastCacheable = i;
      break;
    }
  }
  if (lastCacheable === -1) {
    return out;
  }

  mark(lastCacheable);

  for (let i = lastCacheable - 1; i >= 0; i--) {
    const candidate = out[i];
    if (candidate?.role === "assistant" && !isNonCacheableAssistantMessage(candidate)) {
      mark(i);
      break;
    }
  }

  return out;
}

function isNonCacheableAssistantMessage(message: ModelMessage): boolean {
  if (message.role !== "assistant") return false;
  if (!Array.isArray(message.content) || message.content.length === 0) return false;
  return message.content.every(
    (part) => part.type === "reasoning" || (part.type === "text" && part.text.length === 0),
  );
}
