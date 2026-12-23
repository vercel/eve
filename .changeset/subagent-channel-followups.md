---
"eve": minor
---

Add descendant subagent stream reading via `session.agent(childId)`, context-only deliveries via `session.send(undefined, { context })` that queue behind open approvals without steering them, `ctx.activeTurn()` and typed session operations on Telegram, Linq, and Photon channels, `sessionId`/`ended`/`status()`/`cancel()` on `AgentSession`, and automatic cleanup when a resumable child session expires on its own timeout.

Thanks @erezkastel (#6767), @dretanacr (#8077), @davidtextful (#4276), @Lukavyi (#4201), and @shoelessness (#1287) for reporting and shaping these improvements.
