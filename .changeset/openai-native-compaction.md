---
"eve": minor
---

OpenAI Responses models, `openai/` on AI Gateway included, now compact on OpenAI.

eve keeps OpenAI's encrypted record as the history, not a text summary, and falls back to a summary with a warning if the call fails. `defaultCompaction()` does this, so `below()` does too. Set `compaction.model`, or use `textCompaction()`, to keep text summaries.

`ctx.call()` takes `tools` and `promptCache` options, so a strategy can send the turn's tools and reuse the turn's prompt cache.
