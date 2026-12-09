---
"eve": minor
---

Add `defineNamespace(name)` so separate dynamic files and hooks can share memoized lookups via `ctx.memo(ns, fn)` or `ctx.memo([ns, ...key], fn)` and coalesce concurrent in-flight calls.
