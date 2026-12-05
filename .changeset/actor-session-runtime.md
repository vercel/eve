---
"eve": patch
---

Run sessions on any key-value store with `definePlatform({ sessions: () => store(kv) })` from `eve/experimental/platform`, with leases that let another process resume a turn whose owner stopped.

`store()` and `memory()` now return the `Sessions` entity instead of `StorePlatformHost`. Workflow tool runs and remote agents are not yet supported on this host.
