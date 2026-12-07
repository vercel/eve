---
"eve": patch
---

Replace the imperative session kernel loop with a pure synchronous state machine in `src/kernel/` driven by a composable effect interpreter in `execution/kernel-host.ts`.
