---
"eve": minor
---

Expose `steerWork` on `defineHarness()` (`eve/experimental/harness`) and enable default non-destructive background-on-steer via `defaultSteeringHarness` so backgroundable foreground work (`bash`, `defineWorkflowTool({ execute })`, and Code Mode) moves to a background task when a steering message arrives.
