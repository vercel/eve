---
"eve": patch
---

Defer `useEveAgent()` session attachment and resume out of synchronous Vue setup so scope disposal, `newSession()`, and `replaceSession()` cancel pending mount resumes without opening a stream.
