---
"eve": patch
---

Thread explicit session context through `@eve/core` execution, harness, and tool-port paths instead of reading ambient `AsyncLocalStorage`, reducing ambient context dependencies across the core runtime.
