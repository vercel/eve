import type { ModelMessage, SystemModelMessage, ToolSet } from "ai";

import { isEphemeralMessage } from "#harness/messages.js";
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
  const lastCacheable = lastCacheableDurableIndex(out, out.length - 1);
  if (lastCacheable === -1) {
    return out;
  }

  markMessage(out, lastCacheable, cache);

  for (let i = lastCacheable - 1; i >= 0; i--) {
    const candidate = out[i];
    if (
      candidate?.role === "assistant" &&
      !isEphemeralMessage(candidate) &&
      !isNonCacheableAssistantMessage(candidate)
    ) {
      markMessage(out, i, cache);
      break;
    }
  }

  return out;
}

export function applyDurableTailCacheBreakpoint(
  messages: readonly ModelMessage[],
  cache: AnthropicCache,
): ModelMessage[] {
  if (messages.length === 0 || !isEphemeralMessage(messages[messages.length - 1]!)) {
    return [...messages];
  }

  const target = lastCacheableDurableIndex(messages, messages.length - 2);
  if (target === -1) {
    return [...messages];
  }

  const out = [...messages];
  markMessage(out, target, cache);
  return out;
}

function lastCacheableDurableIndex(messages: readonly ModelMessage[], startIndex: number): number {
  for (let i = startIndex; i >= 0; i--) {
    const candidate = messages[i];
    if (
      candidate !== undefined &&
      !isEphemeralMessage(candidate) &&
      !isNonCacheableAssistantMessage(candidate)
    ) {
      return i;
    }
  }
  return -1;
}

function markMessage(out: ModelMessage[], index: number, cache: AnthropicCache): void {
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
}

function isNonCacheableAssistantMessage(message: ModelMessage): boolean {
  if (message.role !== "assistant") return false;
  if (!Array.isArray(message.content) || message.content.length === 0) return false;
  return message.content.every(
    (part) => part.type === "reasoning" || (part.type === "text" && part.text.length === 0),
  );
}
