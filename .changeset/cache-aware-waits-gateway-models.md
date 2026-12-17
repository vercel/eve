---
"eve": patch
---

Allow `modelOptions.promptCache.experimentalCacheAwareWaits` on every AI Gateway model, and announce wait budgets for OpenAI, Codex and Azure models.

Until now eve rejected the whole `promptCache` object on a non-Anthropic Gateway model, so an agent that enabled `experimentalCacheAwareWaits` failed to compile or threw from a dynamic model selection when it picked a Gemini or OpenAI model. eve now rejects only `promptCache.anthropic` there. When `experimentalCacheAwareWaits` is on and an OpenAI, Codex, Azure or `openai/*` Gateway model sets an explicit cache lifetime in `providerOptions` (`promptCacheOptions.ttl` or `promptCacheRetention`) that the OpenAI SDK declares the model supports, so for example `promptCacheRetention` on GPT-6 models and models the SDK does not list announce nothing, eve announces a wait budget of 25 minutes for `promptCacheOptions.ttl: "30m"`, 10 hours for `"12h"`, 4 minutes for `promptCacheRetention: "in_memory"` and 20 hours for `"24h"`. Models without a known cache lifetime, such as Gemini and OpenAI with implicit caching, announce nothing.
