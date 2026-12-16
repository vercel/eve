---
"eve": patch
---

Answer a request with the status and body of an `HttpError` that a compiled-artifacts override's `resolve` or `materialize` throws, so a host can refuse a request with a 4xx such as 422 instead of every failure becoming a structured 500.

Any other error still answers a structured 500 that hides the cause. Import `HttpError` from `eve/channels/auth`.
