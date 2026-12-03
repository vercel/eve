---
"eve": minor
---

Enable inline Workflow delivery by default in production eve hosts.

The first eligible start or hook resume in a request can execute in that request; additional calls and child runs use the queue.

Set `WORKFLOW_INLINE_DELIVERY=0` at runtime to disable inline delivery. Building with `0` omits the caller-bundle import; rebuild without `0` to restore the default. Development builds use queued delivery.
