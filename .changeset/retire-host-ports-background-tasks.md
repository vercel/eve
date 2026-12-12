---
"eve": patch
---

Retire `HostPorts.backgroundTasks` by moving pure, Node-free background-task table, context delivery, and dispatch primitives into `@eve/core` so Workflow and embedded hosts share a single implementation.
