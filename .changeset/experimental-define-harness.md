---
"eve": minor
---

Expose `defineHarness` and `defaultEveHarness` from `eve/experimental/harness` via `defineAgent({ experimental: { harness } })`, and add `ctx.getSandbox()` to `CompactionContext` and `HarnessContext` so custom harnesses and compaction strategies can read and write session sandbox files directly.
