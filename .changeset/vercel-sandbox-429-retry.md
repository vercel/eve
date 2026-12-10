---
"eve": patch
---

Retry short Vercel Sandbox `429` vCPU allocation rate-limit bursts inline (parsing `Retry: wait about N second(s)` hints when `Retry-After` headers are absent) before escalating to `RetryableError`, and retry transient `EPERM`/`EBUSY` rename collisions in the authored-module cache.
