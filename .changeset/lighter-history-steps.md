---
"eve": patch
---

Reduce per-step CPU and allocation on long sessions by caching token estimates for frozen messages, copying history for compaction only when a strategy reads it, and reusing frozen session state when computing step deltas.
