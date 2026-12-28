---
"eve": minor
---

Add harness-governed idle session code upgrades via the `codeUpgrade` stage, `createCodeUpgradeHarness()`, and `defaultCodeUpgradeHarness` across local, fenced/World actor, and Workflow hosts.

Includes a quarantined pre-1.31 Workflow handoff receiver (`packages/eve/src/backcompat/v30-handoff/`) so live pre-1.31 sessions upgrade cleanly onto 1.31+ while parked after their next turn. Sunset condition: remove `packages/eve/src/backcompat/v30-handoff/` once pre-1.31 deployments have drained past the 30-day default session timeout.
