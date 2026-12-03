---
"eve": patch
---

Handler-form schedules now log and propagate rejected `waitUntil` promises after settling registered tasks instead of discarding them silently.

Thanks @coygeek for reporting this in #6127.
