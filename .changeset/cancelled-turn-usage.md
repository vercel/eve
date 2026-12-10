---
"eve": patch
---

Record the usage a provider reports when a turn is cancelled mid-generation, so `usage.recorded` and the cancelled turn's usage include the interrupted model call.

Thanks @0xbhvn for reporting this in #952.
