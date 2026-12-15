---
"eve": patch
---

Evals now accept `agent/list_tasks` when `agent({ models })`, `agentRouter()`, or a custom workflow opens a copy of the root agent.

Use the delegation target as the prefix, even when the model can’t call a tool with that name.
