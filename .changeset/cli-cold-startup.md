---
"eve": patch
---

Reduce `eve` CLI cold startup time by fast-pathing simple `engines.node` checks, speeding up workspace freshness checks, removing eager Zod parsing from CLI startup, and deferring action-only command imports.
