---
"eve": minor
---

Name the finish reason when the compaction model returns an empty summary, and say when it ran out of output tokens before writing any text. `ctx.call()` in a compaction strategy now also returns `finishReason`.
