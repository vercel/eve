---
"eve": patch
---

Fix `createMaxStepsHarness` double-counting harness tool-call steps when resuming after a tool call and ensure outer max-steps layers cleanly override inner limits and preserve underlying actions.
