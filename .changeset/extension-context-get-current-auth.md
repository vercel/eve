---
"eve": patch
---

Fix `eve build` failing with `MISSING_EXPORT` when code bundled into an extension imports `getCurrentAuth` from `eve/context`.
