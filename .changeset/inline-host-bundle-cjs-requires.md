---
"eve": patch
---

Inline CommonJS `require()` dependencies of inlined packages during hosted builds instead of emitting build-machine absolute paths that fail at runtime.

Thanks @KingAmo for reporting this in #6035.
