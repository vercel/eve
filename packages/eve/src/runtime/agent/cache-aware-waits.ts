import type { ModelMessage } from "ai";

import { announce } from "#definitions/messages.js";
import type { RequestMessages } from "#execution/model-port/call/request.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import {
  mergeGatewayAutoCaching,
  omitGatewayAutoCaching,
} from "#execution/model-port/prompt-cache.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";

export interface CacheWaitTarget {
  readonly profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">;
  readonly reference: { readonly promptCache?: { readonly experimentalCacheAwareWaits?: boolean } };
}

export const PROMPT_CACHE_ANNOUNCEMENT_KEY = "eve.promptCache";

function effectiveStepProviderOptions(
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

export type CacheAwareWaitTtl = "5m" | "30m" | "1h" | "12h" | "24h";

/** About 80% to 83% of each cache lifetime, leaving room for the request to start. */
const CACHE_AWARE_WAIT_BUDGET_SECONDS: Readonly<Record<CacheAwareWaitTtl, number>> = {
  "5m": 240,
  "30m": 1500,
  "1h": 3000,
  "12h": 36000,
  "24h": 72000,
};

const OPENAI_CACHE_PROVIDERS: ReadonlySet<string> = new Set(["openai", "codex", "azure"]);

function openaiCacheTtl(options: unknown): CacheAwareWaitTtl | undefined {
  if (!isObject(options)) return undefined;
  const ttl = isObject(options.promptCacheOptions) ? options.promptCacheOptions.ttl : undefined;
  if (ttl === "30m" || ttl === "12h") return ttl;
  if (options.promptCacheRetention === "in_memory") return "5m";
  if (options.promptCacheRetention === "24h") return "24h";
  return undefined;
}

function explicitOpenAICacheTtl(
  provider: string,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): CacheAwareWaitTtl | undefined {
  if (!OPENAI_CACHE_PROVIDERS.has(provider)) return undefined;
  return (
    (provider === "azure" ? openaiCacheTtl(providerOptions?.azure) : undefined) ??
    openaiCacheTtl(providerOptions?.openai)
  );
}

export function cacheAwareWaitTtl(
  { profile, reference }: CacheWaitTarget,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): CacheAwareWaitTtl | undefined {
  if (reference.promptCache?.experimentalCacheAwareWaits !== true) return undefined;
  return (
    profile.anthropicCache?.ttl ??
    (profile.gateway &&
    profile.provider === "anthropic" &&
    (providerOptions?.gateway as { caching?: unknown } | undefined)?.caching === "auto"
      ? "5m"
      : explicitOpenAICacheTtl(profile.provider, providerOptions))
  );
}

export function promptCacheAnnouncement(
  ttl: CacheAwareWaitTtl | undefined,
): Readonly<Record<string, Announcement>> {
  return {
    [PROMPT_CACHE_ANNOUNCEMENT_KEY]: {
      initial: "",
      kind: "context.state",
      render: (prev) =>
        ttl !== undefined
          ? `Prompt cache: prefix stays warm ~${ttl} from request start (waits/tools do not refresh it). For large contexts, keep waits, sleeps, or polls <=${CACHE_AWARE_WAIT_BUDGET_SECONDS[ttl]}s to hit cache; never shorten requested delays.`
          : prev
            ? `Prompt cache: active model no longer uses the ${prev} wait budget; do not shorten waits or split sleeps.`
            : undefined,
      value: ttl ?? "",
    },
  };
}

function textOf(content: ModelMessage["content"]): string | undefined {
  return typeof content === "string"
    ? content
    : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
      ? content[0].text
      : undefined;
}

export function withPromptCacheAnnouncement(
  callMessages: readonly ModelMessage[],
  turnMessages: readonly HarnessModelMessage[],
  request: RequestMessages,
  target: CacheWaitTarget,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): readonly [ModelMessage[], RequestMessages] {
  const next = announce(
    { historyState: request.historyState, record: request.history },
    new Set(turnMessages),
    promptCacheAnnouncement(
      cacheAwareWaitTtl(target, effectiveStepProviderOptions(target.profile, providerOptions)),
    ),
  );
  if (next.record === request.history) return [[...callMessages], request];
  const note = next.record.find((m) => !request.history.includes(m));
  const out = [...callMessages];
  if (note !== undefined) {
    const first = turnMessages[0];
    const firstText = first === undefined ? undefined : textOf(first.content);
    const i =
      first === undefined
        ? out.length
        : out.findLastIndex(
            (m) =>
              m.role === first.role &&
              (m.content === first.content ||
                (firstText !== undefined && textOf(m.content) === firstText)),
          );
    out.splice(i === -1 ? out.length : i, 0, note);
  }
  return [out, { ...request, history: next.record, historyState: next.historyState }];
}
