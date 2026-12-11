---
"eve": patch
---

Avoid full-history stream replay on stateless per-request HTTP and webhook follow-up deliveries by sharing observed stream cursors per runtime, reusing cached Nitro workflow runtimes per compiled bundle, and probing the stream tail before dispatch on cold session handles.
