---
"eve": patch
---

Claim channel aliases before the stable session inbox during handoffs, keep deferred timeout startup failures from aborting an in-flight prewarm handoff, and handle force-claimed aliases without failing the session with `HookConflictError`.
