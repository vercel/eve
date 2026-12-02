---
"eve": minor
---

Support opt-in inline Workflow delivery in production builds with `WORKFLOW_INLINE_DELIVERY=1` at build time and runtime.

The first eligible start or hook resume in a request can execute in that request; additional calls and child runs use the queue.
