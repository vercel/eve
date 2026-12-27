---
"eve": patch
---

Speed up deployment handoffs by pre-booting the successor run on the accepting deployment in parallel with waking the previous owner, pre-creating idle handoff hooks off the critical path, and removing redundant validation and hook round trips on the new build.
