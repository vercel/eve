---
"eve": minor
---

Add a shared `origin_principal`, `origin_principal_kind` and `origin_hops` session auth contract, with `readSessionOrigin` and `sessionOriginAttributes` helpers on `eve/internal/channels`.

Every channel wake, including route sessions, `ctx.from`, `ctx.to`, `attachSession`, schedules and A2A, now drops a send whose origin has already made 8 agent-to-agent hops, logs it once and starts no session or turn. Channel routes answer a dropped wake with a terminal 200 so providers do not retry, and hosts can change the limit with `maxOriginHops` on the session runtime config or `createRuntime`.
