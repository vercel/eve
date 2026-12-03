---
"eve": minor
---

`teamsChannel` `onMessage` hooks can now call `ctx.send()`, `ctx.respond()`, `ctx.cancel()`, `ctx.compact()`, `ctx.clear()`, `ctx.end()`, and `ctx.resolveSession()` on the message's chat or thread, matching Slack message hooks.

This lets a Teams app handle reset commands such as `/new` or `/clear` directly from `onMessage`, including in personal chats, which keep one long-lived session.
