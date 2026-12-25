---
"eve": patch
---

Fix premature context compaction for static models by hydrating model context windows from compiled model metadata, excluding opaque provider thought signatures from token estimates, and raising the unknown-window compaction fallback threshold from 100k to 200k tokens.
