---
"eve": patch
---

Place turn-local client context after durable conversation messages and anchor Anthropic prompt caching on the last durable message so subsequent turns reuse the cached prefix.

Thanks @NjaalWiik for reporting this in #6149.
