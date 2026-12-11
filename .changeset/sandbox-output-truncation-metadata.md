---
"eve": patch
---

Keep sandbox output line caps from splitting emoji and other surrogate pairs, and add an internal `truncateOutput` helper that reports kept text with `truncated`, `originalBytes`, and `keptBytes` metadata under strict UTF-8-safe byte and line budgets.
