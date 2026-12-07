---
"eve": patch
---

Fix deployed turns failing when `eve/extensions/self-modification/remote` is mounted, because its `modify` subagent set an `approval` that dynamic subagents cannot select.

The subagent now withholds itself while other people's messages steer the turn (`steeredBy` is set), and `publish` and `registry_add` keep their own `steered()` approval. Thanks @nicklausroach for reporting this and proposing the fix in #7215.
