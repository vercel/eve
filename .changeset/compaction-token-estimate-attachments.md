---
"eve": patch
---

Compaction no longer starts too early and no longer empties the kept tail. `estimateTokens` ignores `providerOptions`, so duplicated Gemini thought signatures stop counting as prompt text, and a mid-turn compaction replaces a request's oversized attachments with a note, keeping its text and the recent messages.
