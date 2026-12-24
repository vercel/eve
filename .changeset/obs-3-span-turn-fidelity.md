---
"eve": minor
---

Roll up turn token usage and cost onto `invoke_agent` spans, preserve error class names on `model.retried` and `model.settled` when `recordOutputs` is `false`, and record optional `runtime` identity on `turn.started` events.
