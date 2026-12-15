---
"eve": patch
---

Evals now accept tool stubs such as `agent/list_tasks` with `agent({ models })`.

Validation rejects root-only tools inside copies and checks nested paths against each dynamic subagent’s own tools.
