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

export function cacheAwareWaitTtl(
  { profile, reference }: CacheWaitTarget,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): "5m" | "1h" | undefined {
  return reference.promptCache?.experimentalCacheAwareWaits === true
    ? (profile.anthropicCache?.ttl ??
        (profile.gateway &&
        profile.provider === "anthropic" &&
        (providerOptions?.gateway as { caching?: unknown } | undefined)?.caching === "auto"
          ? "5m"
          : undefined))
    : undefined;
}

export function promptCacheAnnouncement(
  ttl: "5m" | "1h" | undefined,
): Readonly<Record<string, Announcement>> {
  return {
    [PROMPT_CACHE_ANNOUNCEMENT_KEY]: {
      initial: "",
      kind: "context.state",
      render: (prev) =>
        ttl !== undefined
          ? `Prompt cache: prefix stays warm ~${ttl} from request start (waits/tools do not refresh it). For large contexts, keep waits, sleeps, or polls <=${ttl === "1h" ? 3000 : 240}s to hit cache; never shorten requested delays.`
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
