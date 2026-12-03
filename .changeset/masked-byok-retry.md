---
"eve": patch
---

Retry transient BYOK model call failures when AI Gateway falls back to its system credential on the same provider, and report the BYOK attempt's error message instead of the system retry's error.

Thanks @zackleman for reporting this in #5913.
