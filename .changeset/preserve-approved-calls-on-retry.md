---
"eve": patch
---

Preserve accepted but unstarted tool approvals across step retries so approved workflow calls run without asking again, and close unstarted calls when recovery stops a step so later approvals pause properly.

Thanks @gshost1 for reporting this in #6368.
