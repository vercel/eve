---
"eve": patch
---

Keep the in-process runtime and subscription owners registered until local session disposal finishes, and skip the Workflow anchor-key check for sessions backed by an in-process line store so `eve eval` and `eve dev` teardown no longer fail with `@workflow/core createWorld()`.
