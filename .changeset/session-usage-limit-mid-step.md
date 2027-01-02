---
"eve": patch
---

A `limits.sessionUsage` limit that ends the session is now also checked before a model step retries its call or compacts history mid-turn, so the session ends with `SESSION_USAGE_LIMIT_REACHED` instead of making more billed calls past the limit.

Thanks @subsy (#8386).
