import type { AnthropicPromptCacheTtl } from "#shared/agent-definition.js";
import {
  defineHarness,
  type Harness,
  type HarnessAnnouncement,
  type HarnessModelSnapshot,
} from "#shared/harness-definition.js";

export const PROMPT_CACHE_ANNOUNCEMENT_KEY = "eve.promptCache";

export function cacheAwareWaitTtl(
  model: Pick<HarnessModelSnapshot, "promptCache">,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): AnthropicPromptCacheTtl | undefined {
  const cache = model.promptCache;
  if (cache?.anthropic === undefined) return undefined;
  if (cache.anthropic.ttl !== undefined) return cache.anthropic.ttl;
  return cache.gateway === true &&
    (providerOptions?.gateway as { readonly caching?: unknown } | undefined)?.caching === "auto"
    ? "5m"
    : undefined;
}

export function promptCacheAnnouncement(
  ttl: AnthropicPromptCacheTtl | undefined,
): HarnessAnnouncement {
  return {
    initial: "",
    key: PROMPT_CACHE_ANNOUNCEMENT_KEY,
    kind: "context.state",
    render: (prev) =>
      ttl !== undefined
        ? `Prompt cache: prefix stays warm ~${ttl} from request start (waits/tools do not refresh it). For large contexts, keep waits, sleeps, or polls <=${ttl === "1h" ? 3000 : 240}s to hit cache; never shorten requested delays.`
        : prev
          ? `Prompt cache: active model no longer uses the ${prev} wait budget; do not shorten waits or split sleeps.`
          : undefined,
    value: ttl ?? "",
  };
}

export const cacheAwareWaitsHarness: Harness = /*#__PURE__*/ defineHarness({
  request: async (ctx, below) => {
    const req = await below();
    if (ctx.purpose === "turn") {
      ctx.announce((request) =>
        promptCacheAnnouncement(cacheAwareWaitTtl(ctx.model, request.providerOptions)),
      );
    }
    return req;
  },
});

export const experimentalCacheAwareWaitsHarness: Harness = /*#__PURE__*/ defineHarness({
  request: async (ctx, below) => {
    const req = await below();
    if (ctx.purpose === "turn") {
      ctx.announce((request) =>
        promptCacheAnnouncement(
          ctx.model.promptCache?.experimentalCacheAwareWaits === true
            ? cacheAwareWaitTtl(ctx.model, request.providerOptions)
            : undefined,
        ),
      );
    }
    return req;
  },
});
