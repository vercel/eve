---
"eve": patch
---

Speed up `eve dev` in-process boot and terminal UI startup by deferring unused runtime, model, workflow, and modal imports and making in-process model metadata loading non-blocking.
