---
"eve": patch
---

Allow `modelOptions.promptCache.experimentalCacheAwareWaits` on every AI Gateway model, and announce wait budgets for OpenAI, Codex and Azure models.

Until now eve rejected the whole `promptCache` object on a non-Anthropic Gateway model, so an agent that enabled `experimentalCacheAwareWaits` failed to compile or threw from a dynamic model selection when it picked a Gemini or OpenAI model. eve now rejects only `promptCache.anthropic` there. When `experimentalCacheAwareWaits` is on and the request to an OpenAI, Codex, Azure or `openai/*` Gateway model actually carries an explicit cache lifetime from `providerOptions` (`promptCacheOptions.ttl` or `promptCacheRetention`; eve serializes the request with the SDK, so lifetimes the SDK drops, such as `promptCacheRetention` on GPT-6 models, are not announced), eve announces a wait budget of 25 minutes for `promptCacheOptions.ttl: "30m"`, 10 hours for `"12h"`, 4 minutes for `promptCacheRetention: "in_memory"` and 20 hours for `"24h"`. Models without a known cache lifetime, such as Gemini and OpenAI with implicit caching, announce nothing.
