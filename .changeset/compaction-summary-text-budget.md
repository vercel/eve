---
"eve": minor
---

Compaction summaries limit their text in eve instead of sending an 8,192-token `maxOutputTokens` cap that counted reasoning.

The limit is a tenth of the compaction threshold by default, or half the room the window leaves above the threshold when that's less, and reasoning doesn't count. The summary call gets output room for that much text plus reasoning. When a summary passes the limit, runs out of output tokens, or comes back empty, eve tells the model which one happened and asks again. A call eve stops at the limit reports `finishReason: "text-limit"` and still counts its estimated usage. Set it with `maxSummaryTokens` on `textCompaction()` and `defaultCompaction()`, and stop any `ctx.call()` at a text limit with `maxTextTokens`. Summary calls keep the turn's reasoning settings.
