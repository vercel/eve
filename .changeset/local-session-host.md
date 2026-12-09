---
"eve": patch
---

`eve/server` session access now works under `eve dev` and in standalone Workflow deployments: `sessions.attach().stream()`, `sessions.end()`, and `sessions.prewarm()` use the local host when installed and otherwise load the Workflow runtime on demand.

Following a live stream includes older session events, in-process shutdown purges zero-retention transcripts, SQLite matches session prefixes case-sensitively, and sandbox output names a full-output file only when that file is retained.
