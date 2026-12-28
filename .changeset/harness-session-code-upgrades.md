---
"eve": minor
---

Add harness-governed idle session code upgrades via the `codeUpgrade` stage, `createCodeUpgradeHarness()`, and `defaultCodeUpgradeHarness` across local, fenced/World actor, and Workflow hosts.

Existing pre-1.31 Workflow sessions continue serving turns immediately and upgrade cleanly onto 1.31+ while parked after turn settlement; this pre-1.31 transition bridge will be removed once pre-1.31 deployments have drained past the 30-day default session timeout.
