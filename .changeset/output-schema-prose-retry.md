---
"eve": patch
---

Retry turns with `outputSchema` up to two times when the model responds in prose without calling `eve__reply`, instead of failing immediately with `OUTPUT_SCHEMA_NOT_FULFILLED`.

Thanks @dohooo for reporting this in #6013.
