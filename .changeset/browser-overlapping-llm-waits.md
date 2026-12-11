---
"eve": patch
---

Suspend the browser fallback async-context lock across raw LLM stream waits so concurrent browser sessions and parallel subagents overlap network I/O without native `AsyncLocalStorage` or `AsyncContext`.
