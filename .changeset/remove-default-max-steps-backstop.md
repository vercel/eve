---
"eve": patch
---

Remove `defaultMaxStepsHarness` from `defaultCoreHarness` and remove the default durable-continuation step fallback so turns have no default per-turn step limit unless callers opt in with `createMaxStepsHarness()` or `defaultMaxStepsHarness`.
