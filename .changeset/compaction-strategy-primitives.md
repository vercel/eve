---
"eve": minor
---

Add `nativeCompaction()` and `referenceCompaction()` to `eve/experimental/compaction`, a `placement` option on `textCompaction()`, and the strategy's name on `context.started`.

`nativeCompaction()` runs the model's own compaction with no text fallback. `placement: "bottom"` puts the checkpoint after the kept messages, and eve's checks and `extractPreviousCheckpoint` accept a checkpoint last. `referenceCompaction()` saves what it compacts to the sandbox under `/tmp/.eve/compaction` and lists the paths in the summary, through the new `getSandbox` on `CompactionContext`. `context.started` carries an optional `strategy` with the name of the strategy that ran.
