---
"eve": patch
---

Re-emit the Linear `select` elicitation with resolution guidance when a freeform reply queues behind an open usage-limit prompt, so the Linear session returns to awaiting input instead of stalling.

Thanks @Lukavyi for reporting this in #3421.
