---
"eve": patch
---

Read a scope's `catalog.json` once per custom skills lookup, deduplicate version reads when listing summaries, and memoize turn skills across steps through `ctx.memo` so multi-step turns avoid redundant storage round-trips.
