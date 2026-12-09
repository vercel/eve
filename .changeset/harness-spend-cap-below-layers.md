---
"eve": minor
---

Setting the retired `experimental.compaction` now fails with a message that names its replacement, `experimental.harness: defineHarness({ compact })`.

The session usage limit now runs below every harness layer, so no layer can lift `limits.sessionUsage` or the default cap, and `defineHarness()` rejects `extends: true` and stage values that aren't functions.
