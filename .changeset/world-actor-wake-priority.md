---
"eve": patch
---

Forward `"background"` priority from `WorldActor` wake paths into `runCoreStep()` so foreground sends preempt queued background wakes without native async context.
