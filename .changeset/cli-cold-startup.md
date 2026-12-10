---
"eve": patch
---

Reduce `eve` CLI cold startup time by fast-pathing simple `engines.node` checks, speeding up workspace freshness checks, removing eager Zod parsing from CLI startup and project discovery, and deferring non-immediate command imports.
