---
"eve": patch
---

Add an internal `truncateUtf8` sandbox helper that truncates on UTF-8 code point boundaries and reports `truncated`, `originalBytes`, and `keptBytes` metadata.
