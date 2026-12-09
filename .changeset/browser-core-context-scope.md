---
"eve": patch
---

Preserve scoped context values across `contextStorage.run()` and reuse a shared empty `HostPorts` sentinel in `runCoreStep()` so browser-bundled `@eve/core` sessions execute cleanly without native `AsyncLocalStorage`.
