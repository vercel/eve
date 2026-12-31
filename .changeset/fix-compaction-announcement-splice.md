---
"eve": patch
---

Fix a request-shaping bug where re-announcing context after mid-turn compaction on turns with file or image attachments could split a trailing assistant tool call from its tool result and fail with a missing tool result error.
