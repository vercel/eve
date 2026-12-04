---
"eve": patch
---

Cache live Vercel sandbox handles in-process for 60 seconds across consecutive steps on warm workers so `resume()` skips redundant `GET /v2/sandboxes/{name}` lookups.
