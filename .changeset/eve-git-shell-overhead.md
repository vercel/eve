---
"eve": patch
---

Reduce sandbox RPC overhead in `eve/extensions/git` by overlapping sandbox lookup with Connect token resolution, collapsing repository-root validation into one command, and folding temporary directory cleanup into lease release.
