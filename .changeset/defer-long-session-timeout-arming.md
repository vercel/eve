---
"eve": patch
---

Defer spawning `sessionTimeoutWorkflow` for 60 seconds when remaining session idle timeout exceeds 60 seconds, reducing concurrent tail latency and eliminating timer runs for short-lived sessions.
