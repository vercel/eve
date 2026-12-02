---
"eve": patch
---

End a resumable subagent task when its child session finishes on its own `sessionTimeoutMs` or ends a turn terminally, and fail sends to ended or stranded agent sessions without retrying.

Thanks @erezkastel for reporting this in #6767.
