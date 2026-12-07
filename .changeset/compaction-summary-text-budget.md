---
"eve": minor
---

Compaction summaries limit their text in eve instead of sending an 8,192-token `maxOutputTokens` cap that counted reasoning.

The limit is a tenth of the compaction threshold by default, and reasoning doesn't count. When a summary passes it or comes back empty, eve tells the model and asks again. Set it with `maxSummaryTokens` on `textCompaction()` and `defaultCompaction()`, and stop any `ctx.call()` at a text limit with `maxTextTokens`. Summary calls keep the turn's reasoning settings.
