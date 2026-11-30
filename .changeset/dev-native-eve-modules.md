---
"eve": patch
---

Load eve's non-step runtime modules natively in `eve dev` hosts instead of bundling a duplicate copy alongside `node_modules/eve`, fixing `HostSandbox` template preparation failing when an agent has skills and restoring sandbox fast paths and connection disposal hooks in development.

Thanks @muratsu for reporting this and diagnosing the duplicate module load in #6971.
