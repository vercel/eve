---
"eve": minor
---

Add `allowEmptyStop` to `HarnessModelOptions` and `HarnessRequest` so root sessions can opt into empty-`stop` recovery retries through `defineHarness({ request })` or `defineHarness({ call })`.

Thanks @zackleman for reporting and proposing this in #5914.
