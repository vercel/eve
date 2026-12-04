---
"eve": patch
---

Follow the session event stream when awaiting `end()` deliveries so `/new` and `/reset` in the development TUI wait for asynchronous session finalization instead of failing before `session.ended` is written.
