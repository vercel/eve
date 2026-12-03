---
"eve": patch
---

Preserve `Retry-After` delays from HTTP 429 responses in the Vercel Sandbox provider by throwing Workflow's `RetryableError` with `retryAfter` set and the original error kept as `cause`.

Thanks @soria-clawd-bot for reporting this in #6706.
