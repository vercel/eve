---
"eve": patch
---

Send the Anthropic compaction block first: client context placed ahead of it now moves behind it, so requests after a native compaction no longer fail with "`compaction` block must be sent first".
