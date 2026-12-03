---
"eve": patch
---

Reduce per-step CPU and allocation by passing frozen session state and context by reference instead of deep-cloning them on every step, while keeping channel state, `defineState()` values, and resumed tool inputs editable.
