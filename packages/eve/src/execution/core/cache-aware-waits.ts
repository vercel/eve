import type { AnthropicPromptCacheTtl } from "#shared/agent-definition.js";
import {
  defineHarness,
  type Harness,
  type HarnessAnnouncement,
  type HarnessModelSnapshot,
  type HarnessPromptCacheIntent,
} from "#shared/harness-definition.js";

export const PROMPT_CACHE_ANNOUNCEMENT_KEY = "eve.promptCache";

export function cacheAwareWaitTtl(
  model: Pick<HarnessModelSnapshot, "promptCache">,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  promptCache?: HarnessPromptCacheIntent,
): AnthropicPromptCacheTtl | undefined {
  if (promptCache?.mode === "off") return undefined;
  const cache = model.promptCache;
  if (cache?.anthropic === undefined) return undefined;
  if (promptCache?.ttl !== undefined) return promptCache.ttl;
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

function createCacheRequestHarness(experimentalOnly: boolean, shapePromptCache: boolean): Harness {
  return defineHarness({
    request: async (ctx, below) => {
      const req = await below();
      if (ctx.purpose !== "turn") return req;
      ctx.announce((request) =>
        promptCacheAnnouncement(
          !experimentalOnly || ctx.model.promptCache?.experimentalCacheAwareWaits === true
            ? cacheAwareWaitTtl(ctx.model, request.providerOptions, request.promptCache)
            : undefined,
        ),
      );
      if (!shapePromptCache || req.promptCache !== undefined) return req;
      return { ...req, promptCache: { mode: "auto" } };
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
