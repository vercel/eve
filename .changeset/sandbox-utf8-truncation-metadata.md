---
"eve": patch
---

Keep sandbox output line caps from splitting UTF-16 surrogate pairs, and share one code-point-safe `truncateUtf8` helper that reports `truncated`, `originalBytes`, and `keptBytes` for sandbox output.
