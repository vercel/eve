---
"eve": patch
---

Suspend outer fallback context scopes during awaited `@eve/core` subagent delivery so synchronous subagents execute cleanly in browser runtimes without native `AsyncLocalStorage`, and accept an injectable `now` clock on `LocalRuntimeOptions`.
