---
"eve": minor
---

Add `nativeCompaction()` and `referenceCompaction()` to `eve/experimental/compaction` and a `placement` option on `textCompaction()`.

`nativeCompaction()` runs the model's own compaction and throws on a model that has none, and `defaultCompaction()` now runs it where it applies. `placement: "bottom"` puts the checkpoint after the kept messages and keeps the live user turn last; eve's checks and `extractPreviousCheckpoint` accept a checkpoint before that turn. `referenceCompaction()` saves what it compacts to the sandbox under `/tmp/.eve/compaction` and lists the paths in the summary, through `getSandbox` on `CompactionContext`. `getSandbox()` resolves the sandbox only when it is open, and `getSandbox({ start: true })` starts it. The shared sandbox file listing also works on the local just-bash sandbox now, so `offloadContent()` can evict old results there.
