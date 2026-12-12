---
"eve": patch
---

Stop compacting before every model call when a large system prompt and tool set leave little room for tool results.

Automatic text compaction now clips the summary so the next tool step of the same size fits below the threshold, and it does not summarize a checkpoint again when that cannot shrink the history. When a single tool step is bigger than the room left for history, eve compacts as before instead of failing the turn.

Thanks @justcarlson for reporting this in #6810.
