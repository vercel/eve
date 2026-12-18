---
"eve": patch
---

Avoid splitting a surrogate pair (e.g. an emoji) when sandbox output truncation caps a long line, which previously left a lone surrogate before ` [truncated]`.
