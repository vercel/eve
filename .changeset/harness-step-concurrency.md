---
"eve": patch
---

Eliminate redundant harness tool, instruction, and request preparation passes per model step, overlap model credential resolution with step evaluation, unify intra-stage concurrency with step-level abort propagation, and cache per-message codec conversions.
