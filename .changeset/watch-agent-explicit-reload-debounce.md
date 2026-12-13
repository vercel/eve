---
"eve": patch
---

Reloading a watched agent in `eve dev` now cancels any pending debounced reload timer before compiling so an explicit reload does not trigger a duplicate second compile.
