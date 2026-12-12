---
"eve": patch
---

Keep sandbox line truncation from splitting UTF-16 surrogate pairs at the line-length cap, and add an internal UTF-8-safe byte truncation helper that reports `truncated`, `originalBytes`, and `keptBytes`.
