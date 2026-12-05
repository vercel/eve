---
"eve": patch
---

Skip the `beginReleaseCommand` guard probe in `eve/extensions/git` when releasing a GitHub credential lease that was freshly acquired less than 5 minutes earlier, saving one sandbox RPC per `git__gh` step.
