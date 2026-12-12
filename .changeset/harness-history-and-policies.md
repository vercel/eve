---
"eve": patch
---

Keep provider-specific separators out of session history and allow compaction to recover from an oversized first message.

Compaction now stores a single marked summary message and can use native compaction on supported Anthropic models. Previously stored two-message summaries remain readable.
