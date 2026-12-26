---
"eve": minor
---

`JustBashSandbox` now runs commands in isolated worker threads with optional hard `commandTimeoutMs` interruption, skips background job claims so parallel `bash` calls always settle, and accepts configurable `network` options (`false` or `JustBashNetworkOptions`).
