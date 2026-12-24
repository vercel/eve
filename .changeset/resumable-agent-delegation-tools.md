---
"eve": minor
---

Support `agent({ models })` inside `defineDynamic()` and unify `agent()`, `agent({ models })`, and `agentRouter()` as resumable delegation tools across static exports, dynamic definitions, embedded `createAgent()` runtimes, and Workflow deployments.

Compatibility shims for in-flight Workflow runs started on earlier releases of `agent({ models })` and `agentRouter()` remain active during rolling upgrades and can be removed one release after this change ships.
