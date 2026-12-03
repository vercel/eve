---
"eve": patch
---

Fix deployed turns failing when `eve/extensions/self-modification/remote` is mounted, because its `modify` subagent set an `approval` that dynamic subagents cannot select.

The `publish` and `registry_add` tools still ask the caller with `steered()` while a turn is steered. Thanks @nicklausroach for reporting this and proposing the fix in #7215.
