---
"eve": patch
---

Stop logging an adapter error when a child subagent forwards a settled interaction or response to a parent hook that no longer exists (e.g. after the parent aborted it).

Genuine delivery errors still propagate.
