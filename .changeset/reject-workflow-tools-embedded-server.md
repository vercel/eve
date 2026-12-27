---
"eve": patch
---

The embedded server `createAgent()` now rejects `defineWorkflowTool()` tools when the agent is resolved, with the same "requires the Workflow runtime" error as the browser entry point, instead of failing each call with a misleading `builtin-durable` continuation driver error.
