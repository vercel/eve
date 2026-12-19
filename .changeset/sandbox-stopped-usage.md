---
"eve": minor
---

Record raw sandbox compute and network usage on the session stream as `sandbox.stopped` events when a sandbox run stops (on idle timeout, explicit `sandbox.stop()` or `sandbox.delete()`, session end, or deferred reconciliation on `resume()`).

Thanks @flo-mair for suggesting this in #8067.
