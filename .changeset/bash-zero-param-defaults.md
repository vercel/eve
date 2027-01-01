---
"eve": minor
---

Improve `eve/tools/bash` defaults without adding new tool parameters: merge `stderr` chronologically into `stdout`, use 40/60 head+tail truncation on non-zero exits and timeouts, append `[stages: ...]` notes for masked upstream pipeline failures without enabling `pipefail`, retain truncated outputs as sandbox-persisted `$OUT_N` spill files under bounded eviction (32 files / 64 MiB / 16 KiB env), surface a seconds-vs-milliseconds clamping notice when `timeout > 120`, and embed shell-quoting guidance in `bash`'s tool description.
