---
"eve": patch
---

Keep sandbox output line capping from splitting emoji and other surrogate pairs, and add an internal `truncateOutput` helper that reports kept and original byte counts alongside the truncated text.
