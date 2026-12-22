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

/** Options for {@link createPromptCacheHarness}. */
export interface PromptCacheHarnessOptions {
  readonly experimentalCacheAwareWaitsOnly?: boolean;
  readonly shapePromptCache?: boolean;
}

/** Creates a prompt-caching harness that sets `promptCache` intent and optionally announces wait budgets. */
export function createPromptCacheHarness(options: PromptCacheHarnessOptions = {}): Harness {
  const experimentalOnly = options.experimentalCacheAwareWaitsOnly === true;
  const shapePromptCache = options.shapePromptCache ?? true;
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

/** Default prompt-cache harness included in {@link defaultCoreHarness}. */
export const defaultPromptCacheHarness: Harness = /*#__PURE__*/ createPromptCacheHarness({
  experimentalCacheAwareWaitsOnly: true,
  shapePromptCache: true,
});
