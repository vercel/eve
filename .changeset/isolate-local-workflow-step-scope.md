---
"eve": patch
---

Isolate child `ctx.agent()` sessions and started local workflows from the parent in-process workflow step scope so child tools and hooks can use `defineState()`.
