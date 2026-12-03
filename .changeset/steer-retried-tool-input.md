---
"eve": patch
---

Steering now stops a retried model call when the failed attempt it replaces had only streamed tool call input, instead of leaving the retry unsteerable until it finishes.

Thanks @frostney for reporting this in #6869.
