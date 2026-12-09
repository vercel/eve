---
"eve": patch
---

`eve/server` session access now works under `eve dev`: `sessions.attach().stream()`, `sessions.end()`, and `sessions.prewarm()` run on the same local session host as embedded sessions.

Following a live stream includes older session events, in-process shutdown purges zero-retention transcripts, SQLite matches session prefixes case-sensitively, and sandbox output names a full-output file only when that file is retained.
