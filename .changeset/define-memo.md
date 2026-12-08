---
"eve": minor
---

Add `defineMemo(name, fn)` to share memoized lookups across separate dynamic files and hooks via `ctx.memo(memo, key)` and coalesce concurrent in-flight calls.
