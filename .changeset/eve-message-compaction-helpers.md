---
"eve": minor
---

Add `EveMessage`-native compaction helpers to `eve/experimental/compaction` (`splitHistory`, `mapToolResults`, `createSummaryMessage`, `markSummaryMessage`, `isSummaryMessage`, `extractSummary`) and a `summary` flag on `EveMessage`, so a `compact` harness can shape the history without touching AI SDK message types.
