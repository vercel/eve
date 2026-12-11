---
"eve": patch
---

Keep sandbox output line capping from splitting UTF-16 surrogate pairs, and add an internal UTF-8 byte truncation helper that reports `truncated`, `originalBytes`, and `keptBytes`.
