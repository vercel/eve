---
"eve": patch
---

Quarantine legacy v26 session and checkpoint-migration compatibility modules under `src/backcompat/` with no behavior change to the `eve/internal/legacy-events` export.

Delete `backcompat/v26/` once historical v26 stream replay and `<= 0.83` session handoffs are no longer required. Keep `backcompat/checkpoints/` while live checkpoint upgrades remain supported.
