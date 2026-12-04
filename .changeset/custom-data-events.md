---
"eve": minor
---

Add app-defined custom data events (`data.emitted` and `data.progress`) with `ctx.emitData()` in hooks and tools, server-side `Session.emitData()` and `sessions.emitData()`, live `onData` callbacks in `useEveAgent` and `SessionStore`, inline turn-scoped `data` message parts, and `latestData` / `sessionData` / `turnData` projection selectors.
