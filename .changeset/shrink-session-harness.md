---
"eve": patch
---

Consolidate the harness turn engine and session runtime internals without changing behavior: model-call request, recovery, and credential helpers fold into their owning modules, stale-response handling folds into HITL delivery, compaction measurement shares one estimate-scale helper, and the in-process host and timers fold into the runtime.
