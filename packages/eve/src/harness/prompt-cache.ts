import type { ModelMessage, SystemModelMessage, ToolSet } from "ai";

import type { ModelProfile } from "#harness/model-profile.js";
import { isObject } from "#shared/guards.js";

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

const PROMPT_CACHE_OPTION_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["anthropic", new Set(["cacheControl", "cache_control"])],
  ["bedrock", new Set(["cachePoint"])],
  ["google", new Set(["cachedContent"])],
  ["openai", new Set(["promptCacheKey", "promptCacheOptions", "promptCacheRetention"])],
]);

const GATEWAY_CACHE_OPTION_KEYS: ReadonlySet<string> = new Set([
  "cacheAnchorMessageIndex",
  "cacheTtl",
  "cache_ttl",
]);

export function omitPromptCaching(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (providerOptions === undefined) return undefined;

  let changed = false;
  const result: Record<string, unknown> = {};

  for (const [namespace, value] of Object.entries(providerOptions)) {
    if (!isObject(value)) {
      result[namespace] = value;
      continue;
    }

    const stripped = omitNamespaceCaching(namespace, value);
    if (stripped === value) {
      result[namespace] = value;
      continue;
    }

    changed = true;
    if (Object.keys(stripped).length > 0) {
      result[namespace] = stripped;
    }
  }

  if (!changed) return providerOptions;
  return Object.keys(result).length === 0 ? undefined : result;
}

function omitNamespaceCaching(
  namespace: string,
  options: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const keys = PROMPT_CACHE_OPTION_KEYS.get(namespace);
  if (namespace !== "gateway" && keys === undefined) return options;

  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    const drop =
      namespace === "gateway"
        ? (key === "caching" && value === "auto") || GATEWAY_CACHE_OPTION_KEYS.has(key)
        : keys!.has(key);
    if (drop) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : options;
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
