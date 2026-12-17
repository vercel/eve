---
"eve": patch
---

Allow `modelOptions.promptCache.experimentalCacheAwareWaits` on every AI Gateway model. eve used to reject the whole `promptCache` object on a non-Anthropic Gateway model, so an agent that enabled it failed to compile, or threw from a dynamic model selection, when it picked a Gemini or OpenAI model. eve now rejects only `promptCache.anthropic` there.
