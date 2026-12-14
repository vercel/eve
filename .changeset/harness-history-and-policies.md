---
"eve": patch
---

Keep provider-specific separators out of session history and allow compaction to recover from an oversized first message.

Compaction now stores a single marked summary message and can use native compaction on supported Anthropic models. Previously stored two-message summaries remain readable. Requires `ai@^7.1.4` as a peer dependency. Turns already mid-flight across an upgrade lose cached turn context for their remaining steps because `ContextCacheKey` is removed.
