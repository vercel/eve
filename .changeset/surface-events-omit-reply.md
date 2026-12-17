---
"eve": minor
---

`surfaceEvents` now takes an `omitReply` option, so a channel whose agents reply through tools can stop eve from posting the agent's final reply.

Failure notices still post, and the default is `false`.
