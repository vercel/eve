import type { LanguageModel, ModelMessage, SystemModelMessage, ToolSet } from "ai";

import type {
  AgentPromptCacheDefinition,
  AnthropicPromptCacheTtl,
} from "#shared/agent-definition.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";
import type {
  HarnessCompactContext,
  HarnessPromptCacheIntent,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

type ProviderOptions = Record<string, JsonObject> | undefined;

export interface NativeCompactionProfile {
  readonly isEnabled?: () => Promise<boolean>;
  compact(
    ctx: HarnessCompactContext,
    fraction: number,
  ): Promise<readonly EveModelMessage[] | undefined>;
  keepRecord(
    summarize: (
      ctx: HarnessCompactContext,
    ) => Promise<readonly EveModelMessage[] | undefined> | readonly EveModelMessage[] | undefined,
  ): (ctx: HarnessCompactContext) => Promise<readonly EveModelMessage[] | undefined>;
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
  readonly anthropicAdaptiveThinking?: boolean;
  readonly anthropicCache: { readonly ttl: AnthropicPromptCacheTtl } | undefined;
  readonly filesOutsideToolResults: boolean;
  readonly googleSearchDropsTools: boolean;
  readonly nativeCompaction: NativeCompactionProfile | undefined;
  readonly rejectsAssistantFinalPrompt: boolean;
}

export const GEMINI_MODEL_ID = /(?:^|\/)gemini(?:[.-]|$)/i;
const PRE_GEMINI_3_MODEL =
  /(^|\/)gemini-(?:[12](?:[.-]|$)|pro(?:-vision)?$|robotics-er-1\.5(?:[.-]|$))/i;

const ADAPTIVE_CLAUDE_MODEL =
  /(?:^|\/)claude-[a-z]+-(?:4[.-](?:[6-9]|[1-9]\d)(?!\d)|[5-9](?:[.-]|$)|\d{2,}(?:[.-]|$))/i;

function lowerCaseOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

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
  const top = provider.split(".")[0]!;
  const gateway = top === "gateway";
  const resolvedProvider = gateway ? modelId.split("/")[0]! : top;
  const anthropic = gateway
    ? resolvedProvider === "anthropic"
    : promptCache?.anthropic !== undefined ||
      provider.includes("anthropic") ||
      (provider.includes("bedrock") && modelId.includes("anthropic"));
  return {
    anthropicAdaptiveThinking: gateway && anthropic && ADAPTIVE_CLAUDE_MODEL.test(modelId),
    anthropicCache: gateway
      ? anthropic && promptCache?.anthropic?.ttl === "1h"
        ? { ttl: "1h" }
        : undefined
      : anthropic
        ? { ttl: promptCache?.anthropic?.ttl ?? "5m" }
        : undefined,
    filesOutsideToolResults:
      !gateway && (provider.endsWith(".chat") || provider.includes("openai-compatible")),
    gateway,
    googleSearchDropsTools: PRE_GEMINI_3_MODEL.test(modelId),
    nativeCompaction,
    provider: resolvedProvider,
    rejectsAssistantFinalPrompt: anthropic,
  };
}

const ANTHROPIC_CACHE_MARKERS = /*#__PURE__*/ (() => {
  const freeze = Object.freeze;
  const m = (ttl?: "1h") =>
    freeze({
      anthropic: freeze({ cacheControl: freeze({ type: "ephemeral", ...(ttl && { ttl }) }) }),
      bedrock: freeze({ cachePoint: freeze({ type: "default", ...(ttl && { ttl }) }) }),
    });
  return freeze({ "1h": m("1h"), "5m": m() });
})();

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

export function compileAttemptPromptCache(
  profile: ModelProfile,
  intent: HarnessPromptCacheIntent | undefined,
  providerOptions: Record<string, JsonObject> | undefined,
): {
  readonly disableProviderCaching: boolean;
  readonly profile: ModelProfile;
  readonly providerOptions: Record<string, JsonObject> | undefined;
} {
  if (!intent) return { disableProviderCaching: false, profile, providerOptions };
  if (intent.mode === "off") {
    return {
      disableProviderCaching: true,
      profile: profile.anthropicCache ? { ...profile, anthropicCache: undefined } : profile,
      providerOptions: omitPromptCaching(providerOptions) as Record<string, JsonObject> | undefined,
    };
  }
  const ttl = intent.ttl ?? profile.anthropicCache?.ttl;
  const anthropicCache =
    profile.provider !== "anthropic" && !profile.anthropicCache
      ? undefined
      : profile.gateway
        ? ttl === "1h"
          ? { ttl: "1h" as const }
          : undefined
        : { ttl: ttl ?? ("5m" as const) };
  const effectiveProfile =
    anthropicCache?.ttl === profile.anthropicCache?.ttl ? profile : { ...profile, anthropicCache };
  return {
    disableProviderCaching: false,
    profile: effectiveProfile,
    providerOptions: effectiveStepProviderOptions(effectiveProfile, providerOptions),
  };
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

const OPENAI_CACHE_KEYS = ["promptCacheKey", "promptCacheOptions", "promptCacheRetention"];
const VERTEX_CACHE_KEYS = ["cacheControl", "cache_control", "cachedContent"];
const PROMPT_CACHE_OPTION_KEYS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["cacheControl", "cache_control"],
  azure: OPENAI_CACHE_KEYS,
  bedrock: ["cachePoint"],
  gateway: ["cacheAnchorMessageIndex", "cacheTtl", "cache_ttl"],
  google: ["cachedContent"],
  googleVertex: VERTEX_CACHE_KEYS,
  openai: OPENAI_CACHE_KEYS,
  vertex: VERTEX_CACHE_KEYS,
};

export function omitPromptCaching(
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (providerOptions === undefined) return undefined;
  let changed = false;
  const result: Record<string, unknown> = {};
  for (const [namespace, value] of Object.entries(providerOptions)) {
    const keys = Object.hasOwn(PROMPT_CACHE_OPTION_KEYS, namespace)
      ? PROMPT_CACHE_OPTION_KEYS[namespace]
      : undefined;
    if (keys === undefined || !isObject(value)) {
      result[namespace] = value;
      continue;
    }
    const entries = Object.entries(value);
    const kept = entries.filter(
      ([key, entry]) =>
        !keys.includes(key) && !(namespace === "gateway" && key === "caching" && entry === "auto"),
    );
    if (kept.length === entries.length) {
      result[namespace] = value;
      continue;
    }
    changed = true;
    if (kept.length > 0) result[namespace] = Object.fromEntries(kept);
  }
  return !changed ? providerOptions : Object.keys(result).length === 0 ? undefined : result;
}

function withAnthropicCache<T extends { readonly providerOptions?: unknown }>(
  target: T,
  cache: AnthropicCache,
): T {
  const existing = isObject(target.providerOptions) ? target.providerOptions : undefined;
  return {
    ...target,
    providerOptions: { ...existing, ...ANTHROPIC_CACHE_MARKERS[cache.ttl] },
  };
}

export const stripToolCacheBreakpoints = (tools: ToolSet): ToolSet =>
  Object.fromEntries(
    Object.entries(tools).map(([k, t]) => {
      const { providerOptions: p, ...r } = t as Record<string, unknown>;
      const po = isObject(p) ? omitPromptCaching(p) : p;
      return [k, po === p ? t : po ? { ...r, providerOptions: po } : r];
    }),
  ) as ToolSet;

export function applyLastToolCacheBreakpoint(tools: ToolSet, cache: AnthropicCache): ToolSet {
  const entries = Object.entries(tools);
  let targetIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if ((entries[i]?.[1] as Record<string, unknown> | undefined)?.type !== "provider") {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex === -1) return tools;
  return Object.fromEntries(
    entries.map(([name, tool], i) => [
      name,
      i === targetIndex ? withAnthropicCache(tool as Record<string, unknown>, cache) : tool,
    ]),
  ) as ToolSet;
}

export function supportsMultiSystemCacheBreakpoints(
  profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
): boolean {
  return (
    profile.anthropicCache !== undefined || (profile.gateway && profile.provider === "anthropic")
  );
}

export function applySystemCacheBreakpoint(
  instructions: readonly SystemModelMessage[],
  cache: AnthropicCache,
): SystemModelMessage[] {
  if (instructions.length === 0) return [];
  const result = [...instructions];
  result[result.length - 1] = withAnthropicCache(result[result.length - 1]!, cache);
  return result;
}

export function applyConversationCacheControl(
  messages: readonly ModelMessage[],
  cache: AnthropicCache,
): ModelMessage[] {
  if (messages.length === 0) return [];
  const out = [...messages];
  let lastCacheable = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (!isNonCacheableAssistantMessage(out[i]!)) {
      lastCacheable = i;
      break;
    }
  }
  if (lastCacheable === -1) return out;
  out[lastCacheable] = withAnthropicCache(out[lastCacheable]!, cache);
  for (let i = lastCacheable - 1; i >= 0; i--) {
    if (out[i]!.role === "assistant" && !isNonCacheableAssistantMessage(out[i]!)) {
      out[i] = withAnthropicCache(out[i]!, cache);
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
