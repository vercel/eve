---
"eve": patch
---

Keep harness-owned state such as memory recall when a session's context is restored in a process that has not built the agent's harness yet, and let memory `scope` and `recall["turn.started"]` update state when the request stage re-runs recall on a cache miss.
