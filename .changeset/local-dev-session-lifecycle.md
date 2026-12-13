---
"eve": patch
---

Fixes local dev sessions to keep queued turns durable across restarts, coalesce adjacent same-principal queue sends at take time, preserve turn-local client context and channel adapter state, and expire only idle sessions.
