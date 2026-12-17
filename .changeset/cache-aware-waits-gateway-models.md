---
"eve": patch
---

Move `modelOptions.promptCache.experimentalCacheAwareWaits` to `modelOptions.experimentalCacheAwareWaits` so it works on every model, including Gemini and OpenAI on AI Gateway.

eve rejected the whole `promptCache` object on a non-Anthropic Gateway model, so an agent that enabled the flag failed to compile, or threw from a dynamic model selection, on those models. `promptCache` still applies only to direct and Anthropic Gateway models. The flag is experimental, so the old nested spelling is no longer accepted: change `modelOptions: { promptCache: { experimentalCacheAwareWaits: true } }` to `modelOptions: { experimentalCacheAwareWaits: true }`.
