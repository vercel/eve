import { effectiveStepProviderOptions } from "#execution/model-port/prompt-cache.js";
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

function createCacheRequestHarness(experimentalOnly: boolean, shapeGateway: boolean): Harness {
  return defineHarness({
    request: async (ctx, below) => {
      const req = await below();
      if (ctx.purpose !== "turn") return req;
      ctx.announce((request) =>
        promptCacheAnnouncement(
          !experimentalOnly || ctx.model.promptCache?.experimentalCacheAwareWaits === true
            ? cacheAwareWaitTtl(ctx.model, request.providerOptions)
            : undefined,
        ),
      );
      if (!shapeGateway || ctx.model.promptCache?.gateway !== true) return req;
      const cache = ctx.model.promptCache;
      const providerOptions = effectiveStepProviderOptions(
        {
          anthropicCache:
            cache.anthropic?.ttl !== undefined ? { ttl: cache.anthropic.ttl } : undefined,
          gateway: true,
          provider: cache.anthropic !== undefined ? "anthropic" : "",
        },
        req.providerOptions,
      );
      if (providerOptions === req.providerOptions) return req;
      if (providerOptions === undefined) {
        const { providerOptions: _dropped, ...rest } = req;
        return rest;
      }
      return { ...req, providerOptions };
    },
  });
}

export const cacheAwareWaitsHarness: Harness = /*#__PURE__*/ createCacheRequestHarness(
  false,
  false,
);

export const promptCacheHarness: Harness = /*#__PURE__*/ createCacheRequestHarness(false, true);

export const defaultPromptCacheHarness: Harness = /*#__PURE__*/ createCacheRequestHarness(
  true,
  true,
);
