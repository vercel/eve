---
"eve": minor
---

Add `defaultToolOutputBudgetHarness` and `createToolOutputBudgetHarness()` (`eve/experimental/harness`) to enforce a default 48,000-byte UTF-8 model-facing budget on tool outputs in `defaultCoreHarness`, with opt-in overrides or `{ maxBytes: Infinity }` to disable.

Thanks @zackleman for reporting this in #5924.
